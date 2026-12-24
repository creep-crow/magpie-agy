#!/usr/bin/env node
/**
 * Zero-dependency keyboard accessibility regression test for the compiled
 * Magpie Swarm MCP App UI (`assets/swarm-ui.html`).
 *
 * Verifies:
 * 1. Polling that reorders workers (within a phase and across phases) preserves
 *    DOM node identity, keyboard focus, and `.worker-summary` expanded state.
 * 2. Removing a focused worker cleans up the stale card and moves focus to a
 *    valid remaining focusable control (falling back to `#swarm-select` when
 *    all workers disappear).
 * 3. Opening `#launcher-drawer` moves focus inside with dialog semantics, and
 *    pressing `Escape` closes the drawer and restores focus to `#btn-new-swarm`.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_HTML_PATH = path.resolve(__dirname, "..", "assets", "swarm-ui.html");

const VOID_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

function decodeEntities(str) {
  return String(str)
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&middot;/g, "\u00b7")
    .replace(/&#8635;/g, "\u21bb")
    .replace(/&amp;/g, "&");
}

function splitTopLevel(input, delimiter) {
  const parts = [];
  let current = "";
  let parenDepth = 0;
  let bracketDepth = 0;
  let quote = "";
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      current += ch;
      if (ch === quote && input[i - 1] !== "\\") quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "(") parenDepth += 1;
    else if (ch === ")") parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === "[") bracketDepth += 1;
    else if (ch === "]") bracketDepth = Math.max(0, bracketDepth - 1);

    if (parenDepth === 0 && bracketDepth === 0) {
      if (delimiter === " " && /\s/.test(ch)) {
        if (current.trim()) {
          parts.push(current.trim());
          current = "";
        }
        continue;
      }
      if (delimiter !== " " && ch === delimiter) {
        if (current.trim()) parts.push(current.trim());
        current = "";
        continue;
      }
    }
    current += ch;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function matchesCompoundSelector(el, compound) {
  if (el?.nodeType !== 1) return false;
  let i = 0;
  const len = compound.length;
  while (i < len) {
    const ch = compound[i];
    if (ch === "#") {
      const m = compound.slice(i + 1).match(/^[a-zA-Z0-9_-]+/);
      if (!m) return false;
      if (el.id !== m[0]) return false;
      i += 1 + m[0].length;
    } else if (ch === ".") {
      const m = compound.slice(i + 1).match(/^[a-zA-Z0-9_-]+/);
      if (!m) return false;
      if (!el.classList.contains(m[0])) return false;
      i += 1 + m[0].length;
    } else if (ch === "[") {
      const end = compound.indexOf("]", i + 1);
      if (end < 0) return false;
      const body = compound.slice(i + 1, end).trim();
      const eq = body.indexOf("=");
      if (eq < 0) {
        if (!el.hasAttribute(body)) return false;
      } else {
        const attrName = body.slice(0, eq).trim();
        let expected = body.slice(eq + 1).trim();
        if (
          (expected.startsWith('"') && expected.endsWith('"')) ||
          (expected.startsWith("'") && expected.endsWith("'"))
        ) {
          expected = expected.slice(1, -1);
        }
        if (el.getAttribute(attrName) !== expected) return false;
      }
      i = end + 1;
    } else if (compound.startsWith(":not(", i)) {
      let depth = 1;
      let j = i + 5;
      while (j < len && depth > 0) {
        if (compound[j] === "(") depth += 1;
        else if (compound[j] === ")") depth -= 1;
        j += 1;
      }
      const inner = compound.slice(i + 5, j - 1).trim();
      if (matchesSelector(el, inner)) return false;
      i = j;
    } else if (ch === "*") {
      i += 1;
    } else {
      const m = compound.slice(i).match(/^[a-zA-Z][a-zA-Z0-9-]*/);
      if (!m) return false;
      if (el.tagName !== m[0].toUpperCase()) return false;
      i += m[0].length;
    }
  }
  return true;
}

function matchesSelector(el, selector) {
  const groups = splitTopLevel(selector, ",");
  for (const group of groups) {
    const parts = splitTopLevel(group, " ");
    if (parts.length === 0) continue;
    if (!matchesCompoundSelector(el, parts[parts.length - 1])) continue;
    let cur = el.parentNode;
    let idx = parts.length - 2;
    while (idx >= 0 && cur && cur.nodeType === 1) {
      if (matchesCompoundSelector(cur, parts[idx])) {
        idx -= 1;
      }
      cur = cur.parentNode;
    }
    if (idx < 0) return true;
  }
  return false;
}

class MiniEvent {
  constructor(type, init = {}) {
    this.type = type;
    this.bubbles = Boolean(init.bubbles);
    this.cancelable = init.cancelable !== false;
    this.defaultPrevented = false;
    this.propagationStopped = false;
    this.target = null;
    this.currentTarget = null;
    this.key = init.key ?? "";
    this.shiftKey = Boolean(init.shiftKey);
    this.data = init.data;
    this.source = init.source;
    this.origin = init.origin ?? "";
  }

  preventDefault() {
    if (this.cancelable) this.defaultPrevented = true;
  }

  stopPropagation() {
    this.propagationStopped = true;
  }
}

class MiniClassList {
  constructor(el) {
    this._el = el;
  }

  _tokens() {
    const raw = this._el._attrs.get("class") || "";
    return raw ? raw.trim().split(/\s+/).filter(Boolean) : [];
  }

  _save(tokens) {
    if (tokens.length === 0) {
      this._el._attrs.delete("class");
    } else {
      this._el._attrs.set("class", tokens.join(" "));
    }
  }

  contains(cls) {
    return this._tokens().includes(cls);
  }

  add(...classes) {
    const set = new Set(this._tokens());
    for (const c of classes) {
      if (c) set.add(c);
    }
    this._save(Array.from(set));
  }

  remove(...classes) {
    const drop = new Set(classes);
    this._save(this._tokens().filter((c) => !drop.has(c)));
  }

  toggle(cls, force) {
    const has = this.contains(cls);
    const next = force === undefined ? !has : Boolean(force);
    if (next && !has) this.add(cls);
    else if (!next && has) this.remove(cls);
    return next;
  }
}

class MiniNode {
  constructor(ownerDocument, nodeType) {
    this.ownerDocument = ownerDocument;
    this.nodeType = nodeType;
    this.parentNode = null;
    this.childNodes = [];
    this._listeners = new Map();
  }

  get isConnected() {
    let cur = this;
    while (cur) {
      if (cur === this.ownerDocument.documentElement || cur === this.ownerDocument) {
        return true;
      }
      cur = cur.parentNode;
    }
    return false;
  }

  contains(other) {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  addEventListener(type, fn) {
    if (typeof fn !== "function") return;
    if (!this._listeners.has(type)) this._listeners.set(type, new Set());
    this._listeners.get(type).add(fn);
  }

  removeEventListener(type, fn) {
    const set = this._listeners.get(type);
    if (set) set.delete(fn);
  }

  dispatchEvent(ev) {
    if (!ev.target) ev.target = this;
    const chain = [];
    let cur = this;
    while (cur) {
      chain.push(cur);
      cur = cur.parentNode;
    }
    if (chain[chain.length - 1] !== this.ownerDocument) {
      chain.push(this.ownerDocument);
    }
    if (this.ownerDocument.defaultView) {
      chain.push(this.ownerDocument.defaultView);
    }
    for (const target of chain) {
      ev.currentTarget = target;
      const set = target._listeners?.get(ev.type);
      if (set) {
        for (const fn of Array.from(set)) {
          fn.call(target, ev);
        }
      }
      if (!ev.bubbles || ev.propagationStopped) break;
    }
    return !ev.defaultPrevented;
  }
}

class MiniText extends MiniNode {
  constructor(ownerDocument, text) {
    super(ownerDocument, 3);
    this._text = String(text ?? "");
  }

  get textContent() {
    return this._text;
  }

  set textContent(val) {
    this._text = String(val ?? "");
  }
}

class MiniElement extends MiniNode {
  constructor(ownerDocument, tagName) {
    super(ownerDocument, 1);
    this.tagName = String(tagName).toUpperCase();
    this._attrs = new Map();
    this.classList = new MiniClassList(this);
    this._value = null;
    this._checked = false;
    this._selected = false;
    this.scrollTop = 0;
    this.scrollHeight = 0;
    this.clientHeight = 0;
    this.style = {
      _props: new Map(),
      setProperty(k, v) {
        this._props.set(k, String(v));
      },
      getPropertyValue(k) {
        return this._props.get(k) || "";
      },
    };
  }

  get children() {
    return this.childNodes.filter((n) => n.nodeType === 1);
  }

  get firstElementChild() {
    return this.children[0] || null;
  }

  get lastElementChild() {
    const ch = this.children;
    return ch.length > 0 ? ch[ch.length - 1] : null;
  }

  get id() {
    return this._attrs.get("id") || "";
  }

  set id(v) {
    this.setAttribute("id", v);
  }

  get className() {
    return this._attrs.get("class") || "";
  }

  set className(v) {
    this.setAttribute("class", v);
  }

  get type() {
    return this._attrs.get("type") || "";
  }

  set type(v) {
    this.setAttribute("type", v);
  }

  get title() {
    return this._attrs.get("title") || "";
  }

  set title(v) {
    this.setAttribute("title", v);
  }

  get placeholder() {
    return this._attrs.get("placeholder") || "";
  }

  set placeholder(v) {
    this.setAttribute("placeholder", v);
  }

  get disabled() {
    return this.hasAttribute("disabled");
  }

  set disabled(v) {
    if (v) this.setAttribute("disabled", "");
    else this.removeAttribute("disabled");
  }

  get inert() {
    return this.hasAttribute("inert");
  }

  set inert(v) {
    if (v) this.setAttribute("inert", "");
    else this.removeAttribute("inert");
  }

  get checked() {
    return this._checked;
  }

  set checked(v) {
    this._checked = Boolean(v);
  }

  get selected() {
    return this._selected;
  }

  set selected(v) {
    this._selected = Boolean(v);
  }

  get value() {
    if (this._value !== null) return this._value;
    if (this.tagName === "SELECT") {
      const opts = this.children.filter((c) => c.tagName === "OPTION");
      const sel = opts.find((o) => o.selected) || opts[0];
      return sel ? sel.value : "";
    }
    if (this.tagName === "TEXTAREA") {
      return this.textContent;
    }
    return this._attrs.get("value") || "";
  }

  set value(v) {
    const str = String(v ?? "");
    this._value = str;
    if (this.tagName === "OPTION") {
      this._attrs.set("value", str);
    } else if (this.tagName === "SELECT") {
      for (const opt of this.children) {
        if (opt.tagName === "OPTION") {
          opt.selected = opt.value === str;
        }
      }
    }
  }

  getAttribute(name) {
    const key = String(name).toLowerCase();
    return this._attrs.has(key) ? this._attrs.get(key) : null;
  }

  setAttribute(name, value) {
    const key = String(name).toLowerCase();
    const str = String(value ?? "");
    this._attrs.set(key, str);
    if (key === "value" && this._value === null) {
      this._value = str;
    } else if (key === "checked") {
      this._checked = true;
    } else if (key === "selected") {
      this._selected = true;
    }
  }

  removeAttribute(name) {
    const key = String(name).toLowerCase();
    this._attrs.delete(key);
    if (key === "checked") this._checked = false;
    if (key === "selected") this._selected = false;
  }

  hasAttribute(name) {
    return this._attrs.has(String(name).toLowerCase());
  }

  get textContent() {
    return this.childNodes.map((n) => n.textContent).join("");
  }

  set textContent(val) {
    for (const child of Array.from(this.childNodes)) {
      this.removeChild(child);
    }
    const str = String(val ?? "");
    if (str) {
      this.appendChild(new MiniText(this.ownerDocument, str));
    }
  }

  set innerHTML(html) {
    for (const child of Array.from(this.childNodes)) {
      this.removeChild(child);
    }
    parseHtmlInto(this.ownerDocument, this, String(html ?? ""));
  }

  _blurIfContainsActive(node) {
    const doc = this.ownerDocument;
    if (doc.activeElement && doc.activeElement !== doc.body && node.contains(doc.activeElement)) {
      doc.activeElement = doc.body;
    }
  }

  removeChild(node) {
    const idx = this.childNodes.indexOf(node);
    if (idx < 0) return node;
    // Simulate real browser behavior: detaching an ancestor of activeElement blurs focus to body.
    this._blurIfContainsActive(node);
    this.childNodes.splice(idx, 1);
    node.parentNode = null;
    return node;
  }

  insertBefore(node, refNode) {
    // Simulate real browser behavior: moving an existing connected node blurs any activeElement inside it.
    if (node.parentNode) {
      node.parentNode.removeChild(node);
    }
    if (!refNode) {
      this.childNodes.push(node);
    } else {
      const idx = this.childNodes.indexOf(refNode);
      if (idx < 0) this.childNodes.push(node);
      else this.childNodes.splice(idx, 0, node);
    }
    node.parentNode = this;
    return node;
  }

  appendChild(node) {
    return this.insertBefore(node, null);
  }

  remove() {
    if (this.parentNode) {
      this.parentNode.removeChild(this);
    }
  }

  focus() {
    if (!this.isConnected || this.disabled) return;
    this.ownerDocument.activeElement = this;
  }

  blur() {
    if (this.ownerDocument.activeElement === this) {
      this.ownerDocument.activeElement = this.ownerDocument.body;
    }
  }

  click() {
    if (this.disabled) return;
    this.dispatchEvent(new MiniEvent("click", { bubbles: true }));
  }

  scrollIntoView() {}

  getBoundingClientRect() {
    return { width: 1280, height: 800, top: 0, left: 0, bottom: 800, right: 1280 };
  }

  matches(selector) {
    return matchesSelector(this, selector);
  }

  closest(selector) {
    let cur = this;
    while (cur && cur.nodeType === 1) {
      if (matchesSelector(cur, selector)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }

  querySelectorAll(selector) {
    const trimmed = String(selector || "").trim();
    if (trimmed.startsWith(":scope >")) {
      const childSelector = trimmed.slice(":scope >".length).trim();
      return this.children.filter((child) => matchesSelector(child, childSelector));
    }
    const out = [];
    const walk = (node) => {
      for (const child of node.childNodes) {
        if (child.nodeType === 1) {
          if (matchesSelector(child, selector)) out.push(child);
          walk(child);
        }
      }
    };
    walk(this);
    return out;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
}

function parseAttributes(rawAttrs, el) {
  const attrRe = /([a-zA-Z0-9_:@-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  for (const m of rawAttrs.matchAll(attrRe)) {
    const name = m[1];
    const val = m[2] ?? m[3] ?? m[4] ?? "";
    el.setAttribute(name, decodeEntities(val));
  }
}

function parseHtmlInto(doc, root, html) {
  const stack = [root];
  const tokenRe =
    /<!--[\s\S]*?-->|<\/([a-zA-Z][a-zA-Z0-9-]*)\s*>|<([a-zA-Z][a-zA-Z0-9-]*)(\s+(?:[^>"']|"[^"]*"|'[^']*')*)?\s*(\/?)>|([^<]+)/g;
  for (const m of html.matchAll(tokenRe)) {
    if (m[0].startsWith("<!--")) continue;
    const parent = stack[stack.length - 1];
    if (m[1]) {
      const closeTag = m[1].toUpperCase();
      for (let i = stack.length - 1; i >= 1; i--) {
        if (stack[i].tagName === closeTag) {
          stack.length = i;
          break;
        }
      }
    } else if (m[2]) {
      const tag = m[2].toLowerCase();
      const rawAttrs = m[3] || "";
      const selfClosing = Boolean(m[4]) || VOID_TAGS.has(tag);
      const el = doc.createElement(tag);
      if (rawAttrs) parseAttributes(rawAttrs, el);
      parent.appendChild(el);
      if (!selfClosing) {
        stack.push(el);
      }
    } else if (m[5]) {
      const text = decodeEntities(m[5]);
      if (text) {
        parent.appendChild(new MiniText(doc, text));
      }
    }
  }
}

class MiniDocument extends MiniNode {
  constructor() {
    super(null, 9);
    this.ownerDocument = this;
    this.defaultView = null;
    this.documentElement = new MiniElement(this, "html");
    this.documentElement.parentNode = this;
    this.head = new MiniElement(this, "head");
    this.body = new MiniElement(this, "body");
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
    this.activeElement = this.body;
  }

  createElement(tagName) {
    return new MiniElement(this, tagName);
  }

  getElementById(id) {
    const walk = (node) => {
      for (const child of node.childNodes) {
        if (child.nodeType === 1) {
          if (child.id === id) return child;
          const hit = walk(child);
          if (hit) return hit;
        }
      }
      return null;
    };
    return walk(this.documentElement);
  }

  querySelector(selector) {
    return this.documentElement.querySelector(selector);
  }

  querySelectorAll(selector) {
    return this.documentElement.querySelectorAll(selector);
  }
}

function extractBodyAndScript(html) {
  const bodyMatch = html.match(/<body>([\s\S]*?)<script>([\s\S]*?)<\/script>\s*<\/body>/i);
  assert.ok(bodyMatch, "assets/swarm-ui.html must contain <body>...<script>...</script></body>");
  return {
    bodyHtml: bodyMatch[1],
    scriptCode: bodyMatch[2].replace(/<\\\/script/gi, "</script"),
  };
}

function flushMicrotasks() {
  return new Promise((resolve) => setImmediate(resolve));
}

function makeSwarmPayload({ workers, board = [] }) {
  return {
    swarm: {
      swarmId: "sw_a11y_01",
      title: "Keyboard Regression Swarm",
      status: "running",
      workspaceRoot: "/workspace/magpie-agy",
      createdAt: "2026-12-21T00:00:00.000Z",
      updatedAt: "2026-12-21T00:00:10.000Z",
      workers,
      board,
    },
    swarms: [
      {
        swarmId: "sw_a11y_01",
        title: "Keyboard Regression Swarm",
        status: "running",
        workerCount: workers.length,
        doneCount: workers.filter((w) => w.status === "done").length,
        boardCount: board.length,
      },
    ],
    gateway: {
      online: true,
      baseUrl: "http://127.0.0.1:3425",
      defaultModel: "codex/gpt-6.1-terra",
      models: [{ id: "codex/gpt-6.1-terra", displayName: "GPT-6.1 Terra" }],
    },
  };
}

export async function runSwarmUiKeyboardRegressionTest(htmlPath = DEFAULT_HTML_PATH) {
  const html = fs.readFileSync(htmlPath, "utf8");
  const { bodyHtml, scriptCode } = extractBodyAndScript(html);

  const document = new MiniDocument();
  parseHtmlInto(document, document.body, bodyHtml);

  const timers = new Set();
  const intervals = new Set();
  const intervalCallbacks = [];
  const windowListeners = new Map();

  let nextPollStructuredContent = null;
  let nextToolCallResult = null;
  const hostCalls = [];

  const mockParent = {
    postMessage(msg) {
      hostCalls.push(msg);
      if (!msg || typeof msg !== "object") return;
      if (msg.method === "ui/initialize" && msg.id !== undefined) {
        queueMicrotask(() => {
          dispatchWindowMessage({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion: "2026-01-26",
              hostInfo: { name: "magpie-a11y-harness", version: "1.0.0" },
              hostCapabilities: { serverTools: {}, message: {} },
              hostContext: { theme: "dark" },
            },
          });
        });
      } else if (msg.method === "tools/call" && msg.id !== undefined) {
        const customResult = nextToolCallResult;
        nextToolCallResult = null;
        queueMicrotask(() => {
          dispatchWindowMessage({
            jsonrpc: "2.0",
            id: msg.id,
            result: customResult || {
              content: [],
              structuredContent: nextPollStructuredContent || {},
            },
          });
        });
      }
    },
  };

  const windowObj = {
    document,
    parent: mockParent,
    innerWidth: 1280,
    innerHeight: 800,
    _listeners: windowListeners,
    addEventListener(type, fn) {
      if (typeof fn !== "function") return;
      if (!windowListeners.has(type)) windowListeners.set(type, new Set());
      windowListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      const set = windowListeners.get(type);
      if (set) set.delete(fn);
    },
    dispatchEvent(ev) {
      const set = windowListeners.get(ev.type);
      if (set) {
        for (const fn of Array.from(set)) {
          fn.call(windowObj, ev);
        }
      }
      return !ev.defaultPrevented;
    },
    matchMedia() {
      return { matches: true };
    },
  };
  windowObj.window = windowObj;
  windowObj.self = windowObj;
  document.defaultView = windowObj;

  function dispatchWindowMessage(data) {
    const ev = new MiniEvent("message", { data, source: mockParent, origin: "" });
    windowObj.dispatchEvent(ev);
  }

  function pushToolResult(structuredContent) {
    dispatchWindowMessage({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: {
        content: [],
        structuredContent,
      },
    });
  }

  async function triggerPollTick(structuredContent) {
    nextPollStructuredContent = structuredContent;
    const pollEntry = intervalCallbacks.find((entry) => entry.ms === 2000 && !entry.cleared);
    assert.ok(pollEntry, "Expected active 2000ms polling interval to be registered");
    await pollEntry.fn();
    await flushMicrotasks();
    await flushMicrotasks();
  }

  class MockResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }

  const quietConsole = {
    debug() {},
    log() {},
    info() {},
    warn() {},
    error: (...args) => console.error(...args),
  };

  const sandbox = {
    window: windowObj,
    self: windowObj,
    globalThis: null,
    document,
    console: quietConsole,
    Event: MiniEvent,
    KeyboardEvent: MiniEvent,
    MessageEvent: MiniEvent,
    ResizeObserver: MockResizeObserver,
    URL,
    AbortController,
    AbortSignal,
    structuredClone,
    requestAnimationFrame(fn) {
      const id = setTimeout(() => {
        timers.delete(id);
        fn(Date.now());
      }, 0);
      timers.add(id);
      return id;
    },
    cancelAnimationFrame(id) {
      timers.delete(id);
      clearTimeout(id);
    },
    setTimeout(fn, ms, ...args) {
      const id = setTimeout(() => {
        timers.delete(id);
        fn(...args);
      }, ms);
      timers.add(id);
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
      clearTimeout(id);
    },
    setInterval(fn, ms, ...args) {
      const entry = { fn: () => fn(...args), ms, cleared: false, id: null };
      const id = setInterval(entry.fn, ms);
      entry.id = id;
      intervals.add(id);
      intervalCallbacks.push(entry);
      return id;
    },
    clearInterval(id) {
      intervals.delete(id);
      clearInterval(id);
      for (const entry of intervalCallbacks) {
        if (entry.id === id) entry.cleared = true;
      }
    },
  };
  sandbox.globalThis = sandbox;

  try {
    vm.runInNewContext(scriptCode, sandbox, { filename: "assets/swarm-ui.html" });
    await flushMicrotasks();
    await flushMicrotasks();

    // -------------------------------------------------------------------------
    // 1. Initial active swarm render + expand summary + reorder during polling
    // -------------------------------------------------------------------------
    const initialWorkers = [
      {
        name: "author",
        role: "author",
        phase: 0,
        status: "working",
        stepsExecuted: 3,
        wakeups: 1,
        tokens: { prompt: 1200, completion: 400 },
        lastSummary: "Initial author summary line 1.\nLine 2.\nLine 3.\nLine 4.",
        filesModified: ["scripts/build-ui.mjs"],
      },
      {
        name: "researcher",
        role: "researcher",
        phase: 0,
        status: "working",
        stepsExecuted: 2,
        wakeups: 1,
        tokens: { prompt: 800, completion: 200 },
        lastSummary: "Initial researcher summary.",
        filesModified: [],
      },
      {
        name: "verifier",
        role: "verifier",
        phase: 1,
        status: "pending",
        dependsOn: ["author"],
        stepsExecuted: 0,
        wakeups: 0,
        tokens: { prompt: 0, completion: 0 },
        lastSummary: "Waiting for author handoff.",
        filesModified: [],
      },
    ];

    pushToolResult(makeSwarmPayload({ workers: initialWorkers }));
    await flushMicrotasks();

    const authorSummaryBtn = document.querySelector('.worker-summary[data-worker="author"]');
    assert.ok(authorSummaryBtn, "Expected .worker-summary button for @author");
    assert.equal(authorSummaryBtn.tagName, "BUTTON", ".worker-summary must be a native <button>");
    assert.equal(authorSummaryBtn.getAttribute("type"), "button");
    assert.equal(authorSummaryBtn.getAttribute("aria-expanded"), "false");
    assert.equal(authorSummaryBtn.classList.contains("clamped"), true);

    // Focus and expand @author summary
    authorSummaryBtn.focus();
    assert.equal(document.activeElement, authorSummaryBtn);
    authorSummaryBtn.click();

    assert.equal(
      authorSummaryBtn.getAttribute("aria-expanded"),
      "true",
      "Activating .worker-summary must set aria-expanded='true'",
    );
    assert.equal(
      authorSummaryBtn.classList.contains("clamped"),
      false,
      "Expanded .worker-summary must remove .clamped class",
    );
    assert.equal(
      document.activeElement,
      authorSummaryBtn,
      "Focus must remain on .worker-summary after toggling expansion",
    );

    // Polling update 1: reorder workers within Phase 0 AND move @author to Phase 1
    const reorderedWorkers = [
      {
        name: "researcher",
        role: "researcher",
        phase: 0,
        status: "done",
        stepsExecuted: 4,
        wakeups: 1,
        tokens: { prompt: 950, completion: 300 },
        lastSummary: "Researcher finished.",
        filesModified: [],
      },
      {
        name: "verifier",
        role: "verifier",
        phase: 1,
        status: "working",
        dependsOn: ["researcher"],
        stepsExecuted: 1,
        wakeups: 1,
        tokens: { prompt: 500, completion: 150 },
        lastSummary: "Verifier started.",
        filesModified: [],
      },
      {
        name: "author",
        role: "author",
        phase: 1,
        status: "working",
        stepsExecuted: 6,
        wakeups: 2,
        tokens: { prompt: 2100, completion: 700 },
        lastSummary: "Updated author summary after polling reorder.",
        filesModified: ["scripts/build-ui.mjs", "scripts/ui-a11y-test.mjs"],
      },
    ];

    await triggerPollTick(makeSwarmPayload({ workers: reorderedWorkers }));

    const pollToolCalls = hostCalls.filter(
      (m) => m && m.method === "tools/call" && m.params?.name === "magpie_ui_get_swarm",
    );
    assert.ok(pollToolCalls.length >= 1, "Polling tick must invoke magpie_ui_get_swarm");

    const phaseLanes = document.querySelectorAll("#dag-lanes .phase-lane");
    assert.equal(phaseLanes.length, 2, "Expected 2 phase lanes after reorder");
    const phase1Workers = phaseLanes[1]
      .querySelectorAll(".worker-card")
      .map((card) => card.getAttribute("data-worker"));
    assert.deepEqual(
      phase1Workers,
      ["verifier", "author"],
      "Expected @verifier then @author in Phase 1 after cross-phase reorder",
    );

    const authorSummaryAfterReorder = document.querySelector('.worker-summary[data-worker="author"]');
    assert.strictEqual(
      authorSummaryAfterReorder,
      authorSummaryBtn,
      "Reordering members during polling must reuse the same .worker-summary DOM node",
    );
    assert.strictEqual(
      document.activeElement,
      authorSummaryBtn,
      "Focus must stay on @author .worker-summary after polling reorders members across phases",
    );
    assert.equal(
      authorSummaryBtn.getAttribute("aria-expanded"),
      "true",
      "Expanded aria-expanded state must survive polling reorder",
    );
    assert.equal(
      authorSummaryBtn.classList.contains("clamped"),
      false,
      "Expanded visual state must survive polling reorder",
    );

    // Polling update 2: reorder workers within Phase 1 (author before verifier)
    const withinPhaseReordered = [reorderedWorkers[0], reorderedWorkers[2], reorderedWorkers[1]];
    await triggerPollTick(makeSwarmPayload({ workers: withinPhaseReordered }));
    const phase1WorkersAfterSwap = document
      .querySelectorAll("#dag-lanes .phase-lane")[1]
      .querySelectorAll(".worker-card")
      .map((card) => card.getAttribute("data-worker"));
    assert.deepEqual(
      phase1WorkersAfterSwap,
      ["author", "verifier"],
      "Expected @author before @verifier after within-phase reorder",
    );
    assert.strictEqual(
      document.activeElement,
      authorSummaryBtn,
      "Focus must stay on @author .worker-summary after within-phase reorder",
    );
    assert.equal(
      authorSummaryBtn.getAttribute("aria-expanded"),
      "true",
      "Expanded state must survive within-phase reorder",
    );

    // -------------------------------------------------------------------------
    // 2. Removing a focused member falls back focus to a valid remaining control
    // -------------------------------------------------------------------------
    const remainingWorkers = reorderedWorkers.filter((w) => w.name !== "author");
    await triggerPollTick(makeSwarmPayload({ workers: remainingWorkers }));

    assert.equal(
      authorSummaryBtn.isConnected,
      false,
      "Removed worker's .worker-summary button must be detached from the DOM",
    );
    const dagLanes = document.getElementById("dag-lanes");
    assert.notStrictEqual(
      document.activeElement,
      document.body,
      "Focus must not fall back to document.body when a focused member is removed",
    );
    assert.equal(
      document.activeElement.isConnected,
      true,
      "Fallback focused element must be connected to the document",
    );
    assert.equal(
      dagLanes.contains(document.activeElement),
      true,
      "Fallback focus must land on a remaining focusable control inside #dag-lanes",
    );
    assert.equal(
      document.activeElement.tagName,
      "BUTTON",
      "Fallback focus inside #dag-lanes should land on an interactive button",
    );

    // Removing ALL remaining workers must fall back cleanly to #swarm-select
    await triggerPollTick(makeSwarmPayload({ workers: [] }));

    const swarmSelect = document.getElementById("swarm-select");
    assert.strictEqual(
      document.activeElement,
      swarmSelect,
      "When all workers are removed while focus is in #dag-lanes, focus must fall back to #swarm-select",
    );

    // -------------------------------------------------------------------------
    // 3. Opening launcher drawer & closing with Escape restores focus to button
    // -------------------------------------------------------------------------
    pushToolResult(makeSwarmPayload({ workers: remainingWorkers }));
    await flushMicrotasks();

    const newSwarmBtn = document.getElementById("btn-new-swarm");
    const drawer = document.getElementById("launcher-drawer");
    const skipLink = document.querySelector(".skip-link");
    const topbar = document.querySelector("header.topbar");
    const mainEl = document.getElementById("main-content");
    const activeView = document.getElementById("active-view");
    const boardScroll = document.getElementById("board-scroll");
    assert.ok(newSwarmBtn && drawer && skipLink && topbar && mainEl && activeView && boardScroll);
    assert.equal(newSwarmBtn.getAttribute("aria-controls"), "launcher-drawer");
    assert.equal(newSwarmBtn.getAttribute("aria-expanded"), "false");
    assert.equal(drawer.getAttribute("role"), "dialog");
    assert.equal(drawer.getAttribute("aria-modal"), "true");
    assert.equal(drawer.getAttribute("aria-labelledby"), "launcher-drawer-title");
    assert.equal(boardScroll.getAttribute("tabindex"), "0");
    assert.equal(boardScroll.getAttribute("role"), "region");
    assert.equal(boardScroll.getAttribute("aria-labelledby"), "board-heading");
    assert.ok(
      html.includes("#board-scroll:focus-visible"),
      "Compiled swarm-ui.html must include #board-scroll:focus-visible indicator rules",
    );
    assert.ok(
      html.includes("min-height:24px") || html.includes("min-height: 24px"),
      "Compiled swarm-ui.html must include 24px minimum target height for .form-error-summary a",
    );

    newSwarmBtn.focus();
    newSwarmBtn.click();

    assert.equal(
      drawer.classList.contains("hidden"),
      false,
      "#launcher-drawer must become visible when #btn-new-swarm is activated",
    );
    assert.equal(newSwarmBtn.getAttribute("aria-expanded"), "true");
    assert.ok(drawer.querySelector("#launcher-drawer-title"), "Open drawer must render #launcher-drawer-title heading");
    assert.equal(
      drawer.contains(document.activeElement),
      true,
      "Opening #launcher-drawer must move focus inside the drawer",
    );
    assert.equal(skipLink.hasAttribute("inert"), true, ".skip-link must be inert while #launcher-drawer is open");
    assert.equal(topbar.hasAttribute("inert"), true, "header.topbar must be inert while #launcher-drawer is open");
    assert.equal(activeView.hasAttribute("inert"), true, "#active-view must be inert while #launcher-drawer is open");
    assert.equal(mainEl.hasAttribute("inert"), false, "#main-content must NOT be inert while #launcher-drawer is open");
    assert.equal(drawer.hasAttribute("inert"), false, "#launcher-drawer must NOT be inert while open");

    // Verify Tab / Shift+Tab focus trap inside #launcher-drawer
    const drawerCloseBtn = drawer.querySelector('button[data-action="close-drawer"]');
    const drawerSubmitBtn = drawer.querySelector('button[data-action="submit-launch"]');
    assert.ok(drawerCloseBtn && drawerSubmitBtn, "Expected close and submit buttons inside #launcher-drawer");
    drawerCloseBtn.focus();
    const shiftTabDrawer = new MiniEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: "Tab",
      shiftKey: true,
    });
    document.dispatchEvent(shiftTabDrawer);
    assert.equal(shiftTabDrawer.defaultPrevented, true, "Shift+Tab on first drawer control must wrap");
    assert.strictEqual(
      document.activeElement,
      drawerSubmitBtn,
      "Shift+Tab from first drawer control must wrap to last focusable control",
    );
    const tabDrawer = new MiniEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: "Tab",
      shiftKey: false,
    });
    document.dispatchEvent(tabDrawer);
    assert.equal(tabDrawer.defaultPrevented, true, "Tab on last drawer control must wrap");
    assert.strictEqual(
      document.activeElement,
      drawerCloseBtn,
      "Tab from last drawer control must wrap to first focusable control",
    );

    // Press Escape on document -> drawer closes, inert clears, and focus returns to #btn-new-swarm
    const escEvent = new MiniEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: "Escape",
    });
    document.dispatchEvent(escEvent);

    assert.equal(escEvent.defaultPrevented, true, "Escape handler should call preventDefault()");
    assert.equal(drawer.classList.contains("hidden"), true, "Pressing Escape must hide #launcher-drawer");
    assert.equal(skipLink.hasAttribute("inert"), false, ".skip-link inert must clear after closing drawer");
    assert.equal(topbar.hasAttribute("inert"), false, "header.topbar inert must clear after closing drawer");
    assert.equal(activeView.hasAttribute("inert"), false, "#active-view inert must clear after closing drawer");
    assert.equal(
      newSwarmBtn.getAttribute("aria-expanded"),
      "false",
      "Closing drawer via Escape must reset aria-expanded='false' on #btn-new-swarm",
    );
    assert.strictEqual(
      document.activeElement,
      newSwarmBtn,
      "Closing #launcher-drawer with Escape must return focus to #btn-new-swarm",
    );

    // -------------------------------------------------------------------------
    // 3b. #stop-confirm-panel focus capture, Tab trap, Escape, cancel & reset
    // -------------------------------------------------------------------------
    const stopBtn = document.getElementById("btn-stop");
    const stopConfirmPanel = document.getElementById("stop-confirm-panel");
    assert.ok(stopBtn && stopConfirmPanel, "Expected #btn-stop and #stop-confirm-panel");
    assert.equal(stopBtn.classList.contains("hidden"), false, "#btn-stop must be visible for running swarm");

    stopBtn.focus();
    stopBtn.click();
    assert.equal(stopConfirmPanel.classList.contains("hidden"), false, "Clicking #btn-stop must open confirm panel");
    const stopAlertDialog = stopConfirmPanel.querySelector('[role="alertdialog"]');
    assert.ok(stopAlertDialog, "Expected role=alertdialog inside #stop-confirm-panel");
    assert.equal(stopAlertDialog.getAttribute("aria-modal"), "true", "Stop alertdialog must set aria-modal='true'");
    assert.equal(
      stopConfirmPanel.contains(document.activeElement),
      true,
      "Opening #stop-confirm-panel must move focus inside the dialog",
    );
    assert.equal(topbar.hasAttribute("inert"), true, "header.topbar must be inert while #stop-confirm-panel is open");
    assert.equal(mainEl.hasAttribute("inert"), false, "#main-content must NOT be inert while confirm panel is open");

    const stopButtons = stopConfirmPanel.querySelectorAll("button:not([disabled])");
    assert.ok(stopButtons.length >= 2, "Expected at least confirm and cancel buttons in stop dialog");
    stopButtons[0].focus();
    const shiftTabStop = new MiniEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: "Tab",
      shiftKey: true,
    });
    document.dispatchEvent(shiftTabStop);
    assert.equal(shiftTabStop.defaultPrevented, true, "Shift+Tab on first stop dialog button must wrap");
    assert.strictEqual(
      document.activeElement,
      stopButtons[stopButtons.length - 1],
      "Shift+Tab in stop dialog must wrap to cancel button",
    );
    const tabStop = new MiniEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: "Tab",
      shiftKey: false,
    });
    document.dispatchEvent(tabStop);
    assert.equal(tabStop.defaultPrevented, true, "Tab on last stop dialog button must wrap");
    assert.strictEqual(
      document.activeElement,
      stopButtons[0],
      "Tab from last stop dialog button must wrap to first button",
    );

    // Escape closes stop confirm and returns focus to #btn-stop
    const escStop = new MiniEvent("keydown", { bubbles: true, cancelable: true, key: "Escape" });
    document.dispatchEvent(escStop);
    assert.equal(escStop.defaultPrevented, true, "Escape must dismiss #stop-confirm-panel");
    assert.equal(stopConfirmPanel.classList.contains("hidden"), true, "Escape must hide #stop-confirm-panel");
    assert.equal(topbar.hasAttribute("inert"), false, "Closing #stop-confirm-panel must clear inert");
    assert.strictEqual(
      document.activeElement,
      stopBtn,
      "Dismissing #stop-confirm-panel with Escape must restore focus to #btn-stop",
    );

    // Reopen and cancel via button -> restores focus to #btn-stop
    stopBtn.click();
    const cancelStopBtn = stopConfirmPanel.querySelector('[data-action="cancel-stop-confirm"]');
    assert.ok(cancelStopBtn, "Expected cancel-stop-confirm button");
    cancelStopBtn.click();
    assert.equal(stopConfirmPanel.classList.contains("hidden"), true, "Cancel must hide #stop-confirm-panel");
    assert.equal(topbar.hasAttribute("inert"), false, "Cancel must clear background inert");
    assert.strictEqual(
      document.activeElement,
      stopBtn,
      "Canceling #stop-confirm-panel must restore focus to #btn-stop",
    );

    // Reopen and switch swarms via tool result -> clears inert and avoids hidden focus
    stopBtn.click();
    assert.equal(topbar.hasAttribute("inert"), true);
    const switchedPayload = makeSwarmPayload({ workers: remainingWorkers });
    switchedPayload.swarm.swarmId = "sw_a11y_02";
    switchedPayload.swarm.status = "completed";
    switchedPayload.swarms.push({
      swarmId: "sw_a11y_02",
      title: "Completed Swarm",
      status: "completed",
      workerCount: remainingWorkers.length,
      doneCount: remainingWorkers.length,
      boardCount: 0,
    });
    pushToolResult(switchedPayload);
    await flushMicrotasks();
    assert.equal(stopConfirmPanel.classList.contains("hidden"), true, "Swarm switch must close #stop-confirm-panel");
    assert.equal(topbar.hasAttribute("inert"), false, "Swarm switch must remove inert from header.topbar");
    assert.equal(activeView.hasAttribute("inert"), false, "Swarm switch must remove inert from #active-view");
    assert.equal(
      Boolean(document.activeElement?.closest(".hidden")),
      false,
      "Swarm switch must not leave focus trapped on a hidden element",
    );
    // Restore original running swarm for subsequent tests
    pushToolResult(makeSwarmPayload({ workers: remainingWorkers }));
    await flushMicrotasks();

    // -------------------------------------------------------------------------
    // 4. Consecutive blank preset switches preserve original draft for Undo
    //    (input custom tasks -> preset A -> preset B -> undo restores role,
    //    dependsOn, and task content)
    // -------------------------------------------------------------------------
    newSwarmBtn.click();
    assert.equal(
      drawer.classList.contains("hidden"),
      false,
      "#launcher-drawer should reopen for preset-undo regression test",
    );

    const drawerForm = drawer.querySelector(".launch-form");
    assert.ok(drawerForm, "Expected .launch-form inside #launcher-drawer");

    let draftRows = drawerForm.querySelectorAll(".worker-draft-row");
    assert.equal(draftRows.length, 2, "Default draft should start with 2 worker rows");

    // Populate custom names, roles, dependencies, and tasks
    draftRows[0].querySelector('[data-field="name"]').value = "lead";
    draftRows[0].querySelector('[data-field="role"]').value = "researcher";
    draftRows[0].querySelector('[data-field="dependsOn"]').value = "";
    draftRows[0].querySelector('[data-field="task"]').value = "调研鉴权链路并输出改动方案";

    draftRows[1].querySelector('[data-field="name"]').value = "auditor";
    draftRows[1].querySelector('[data-field="role"]').value = "verifier";
    draftRows[1].querySelector('[data-field="dependsOn"]').value = "lead";
    draftRows[1].querySelector('[data-field="task"]').value = "核对 @lead 的方案并补充边界用例";

    // Switch to Preset A (single blank worker) -> snapshots custom draft
    const presetSingleBtn = drawerForm.querySelector('[data-action="preset-single"]');
    const presetParallelBtn = drawerForm.querySelector('[data-action="preset-parallel"]');
    assert.ok(presetSingleBtn && presetParallelBtn, "Expected preset buttons in launch form");

    presetSingleBtn.click();
    draftRows = drawerForm.querySelectorAll(".worker-draft-row");
    assert.equal(draftRows.length, 1, "preset-single should replace draft with 1 worker");
    assert.equal(draftRows[0].querySelector('[data-field="task"]').value, "", "preset-single must leave task empty");
    let undoBanner = drawerForm.querySelector(".preset-undo-banner");
    assert.ok(undoBanner, "Undo banner must appear after replacing non-empty custom draft");
    assert.ok(undoBanner.textContent.includes("单 Worker"), "Undo banner should mention Preset A label");

    // Switch to Preset B (parallel blank workers) without clicking dismiss -> must keep original snapshot
    presetParallelBtn.click();
    draftRows = drawerForm.querySelectorAll(".worker-draft-row");
    assert.equal(draftRows.length, 2, "preset-parallel should replace draft with 2 workers");
    assert.equal(
      draftRows[0].querySelector('[data-field="task"]').value,
      "",
      "preset-parallel worker 1 must leave task empty",
    );
    assert.equal(
      draftRows[1].querySelector('[data-field="task"]').value,
      "",
      "preset-parallel worker 2 must leave task empty",
    );
    undoBanner = drawerForm.querySelector(".preset-undo-banner");
    assert.ok(undoBanner, "Undo banner must remain available after switching consecutively to another blank preset");
    assert.ok(
      undoBanner.textContent.includes("并行调研"),
      "Undo banner should update label to Preset B while keeping original snapshot",
    );

    // Click Undo -> original custom names, roles, dependencies, and tasks must all be restored
    const undoBtn = drawerForm.querySelector('[data-action="undo-preset"]');
    assert.ok(undoBtn, "Expected undo-preset button inside undo banner");
    undoBtn.click();

    draftRows = drawerForm.querySelectorAll(".worker-draft-row");
    assert.equal(draftRows.length, 2, "Undo must restore original 2 custom workers");
    assert.equal(draftRows[0].querySelector('[data-field="name"]').value, "lead");
    assert.equal(draftRows[0].querySelector('[data-field="role"]').value, "researcher");
    assert.equal(draftRows[0].querySelector('[data-field="dependsOn"]').value, "");
    assert.equal(draftRows[0].querySelector('[data-field="task"]').value, "调研鉴权链路并输出改动方案");
    assert.equal(draftRows[1].querySelector('[data-field="name"]').value, "auditor");
    assert.equal(draftRows[1].querySelector('[data-field="role"]').value, "verifier");
    assert.equal(draftRows[1].querySelector('[data-field="dependsOn"]').value, "lead");
    assert.equal(draftRows[1].querySelector('[data-field="task"]').value, "核对 @lead 的方案并补充边界用例");
    assert.equal(
      drawerForm.querySelector(".preset-undo-banner"),
      null,
      "Undo banner must clear after restoring the original draft",
    );

    // Dismissing the banner explicitly should prevent later blank preset switches from resurrecting it
    presetSingleBtn.click();
    const dismissBtn = drawerForm.querySelector('[data-action="dismiss-preset-undo"]');
    assert.ok(dismissBtn, "Expected dismiss-preset-undo button after switching preset");
    dismissBtn.click();
    assert.equal(drawerForm.querySelector(".preset-undo-banner"), null, "Dismissing undo banner must hide it");
    presetParallelBtn.click();
    assert.equal(
      drawerForm.querySelector(".preset-undo-banner"),
      null,
      "Switching between blank presets after explicit dismiss must not resurrect undo banner",
    );

    // Close drawer from section 4 before testing server-error alerts & Clone/Discard flows
    document.dispatchEvent(new MiniEvent("keydown", { bubbles: true, cancelable: true, key: "Escape" }));
    assert.equal(drawer.classList.contains("hidden"), true);

    // -------------------------------------------------------------------------
    // 5. Server rejection announces error inside open dialog while background
    //    (including #toast) remains inert
    // -------------------------------------------------------------------------
    const toastEl = document.getElementById("toast");
    assert.ok(toastEl, "Expected #toast element");

    // 5a: Server rejects magpie_ui_start_swarm while #launcher-drawer is open
    newSwarmBtn.focus();
    newSwarmBtn.click();
    assert.equal(drawer.classList.contains("hidden"), false, "Drawer must be open before launch error test");
    assert.equal(toastEl.hasAttribute("inert"), true, "#toast must remain inert while #launcher-drawer is open");
    const errDrawerForm = drawer.querySelector(".launch-form");
    const errDrawerRows = errDrawerForm.querySelectorAll(".worker-draft-row");
    errDrawerRows[0].querySelector('[data-field="task"]').value = "实现核心逻辑";
    if (errDrawerRows[1]) errDrawerRows[1].querySelector('[data-field="task"]').value = "校验核心逻辑";

    nextToolCallResult = {
      isError: true,
      content: [{ type: "text", text: "网关拒绝启动：并发任务数已达上限" }],
    };
    const errSubmitBtn = errDrawerForm.querySelector('[data-action="submit-launch"]');
    errSubmitBtn.click();
    await flushMicrotasks();
    await flushMicrotasks();

    assert.equal(drawer.classList.contains("hidden"), false, "Drawer must remain open when start fails");
    assert.equal(toastEl.hasAttribute("inert"), true, "#toast must stay inert after launch failure");
    assert.equal(topbar.hasAttribute("inert"), true, "header.topbar must stay inert after launch failure");
    const launchErrSummary = drawer.querySelector(".form-error-summary");
    assert.ok(launchErrSummary, "Expected .form-error-summary inside #launcher-drawer");
    assert.equal(launchErrSummary.getAttribute("role"), "alert", "Launch error summary must have role='alert'");
    assert.equal(
      launchErrSummary.getAttribute("aria-atomic"),
      "true",
      "Launch error summary must be aria-atomic='true'",
    );
    assert.equal(launchErrSummary.classList.contains("has-errors"), true, "Launch error summary must be visible");
    assert.equal(
      Boolean(launchErrSummary.closest("[inert]")),
      false,
      "In-dialog launch error alert must NOT be inside an inert ancestor",
    );
    assert.ok(
      launchErrSummary.textContent.includes("网关拒绝启动：并发任务数已达上限"),
      "In-dialog launch error alert must announce the server rejection message",
    );
    document.dispatchEvent(new MiniEvent("keydown", { bubbles: true, cancelable: true, key: "Escape" }));
    assert.equal(drawer.classList.contains("hidden"), true);

    // 5b: Server rejects magpie_ui_stop_swarm while #stop-confirm-panel is open
    stopBtn.focus();
    stopBtn.click();
    assert.equal(stopConfirmPanel.classList.contains("hidden"), false);
    assert.equal(toastEl.hasAttribute("inert"), true, "#toast must be inert while #stop-confirm-panel is open");

    nextToolCallResult = {
      isError: true,
      content: [{ type: "text", text: "停止请求被拒绝：工作进程正在写入快照" }],
    };
    const confirmStopKeepBtn = stopConfirmPanel.querySelector('[data-action="confirm-stop-keep"]');
    assert.ok(confirmStopKeepBtn, "Expected confirm-stop-keep button");
    confirmStopKeepBtn.click();
    await flushMicrotasks();
    await flushMicrotasks();

    assert.equal(stopConfirmPanel.classList.contains("hidden"), false, "Stop confirm must stay open on server error");
    assert.equal(toastEl.hasAttribute("inert"), true, "#toast must stay inert after stop failure");
    assert.equal(topbar.hasAttribute("inert"), true, "header.topbar must stay inert after stop failure");
    const stopErrAlert = stopConfirmPanel.querySelector('.confirm-error[role="alert"]');
    assert.ok(stopErrAlert, "Expected .confirm-error[role='alert'] inside #stop-confirm-panel");
    assert.equal(stopErrAlert.getAttribute("aria-live"), "assertive");
    assert.equal(stopErrAlert.getAttribute("aria-atomic"), "true");
    assert.equal(stopErrAlert.classList.contains("has-error"), true);
    assert.equal(
      Boolean(stopErrAlert.closest("[inert]")),
      false,
      "In-dialog stop error alert must NOT be inside an inert ancestor",
    );
    assert.ok(
      stopErrAlert.textContent.includes("停止请求被拒绝：工作进程正在写入快照"),
      "In-dialog stop error alert must announce the server rejection message",
    );
    document.dispatchEvent(new MiniEvent("keydown", { bubbles: true, cancelable: true, key: "Escape" }));
    assert.equal(stopConfirmPanel.classList.contains("hidden"), true);

    // -------------------------------------------------------------------------
    // 6. Clone trigger focus restoration & irreversible discard default focus
    // -------------------------------------------------------------------------
    const terminalWorktreePayload = makeSwarmPayload({
      workers: [
        {
          name: "author",
          role: "author",
          phase: 0,
          status: "done",
          isolatedWorktree: true,
          worktreePath: "/tmp/wt-author",
          stepsExecuted: 3,
          wakeups: 1,
          tokens: { prompt: 500, completion: 200 },
          lastSummary: "Completed isolated work.",
          filesModified: ["scripts/build-ui.mjs"],
        },
      ],
    });
    terminalWorktreePayload.swarm.swarmId = "sw_a11y_wt_01";
    terminalWorktreePayload.swarm.status = "completed";
    terminalWorktreePayload.swarm.isolatedWorktree = true;
    terminalWorktreePayload.swarm.worktreesCleanedUp = false;
    pushToolResult(terminalWorktreePayload);
    await flushMicrotasks();

    // Clone opens drawer -> Escape restores focus to #btn-clone-swarm (NOT #btn-new-swarm)
    const cloneBtn = document.getElementById("btn-clone-swarm");
    assert.ok(
      cloneBtn && !cloneBtn.classList.contains("hidden"),
      "Expected visible #btn-clone-swarm on completed swarm",
    );
    cloneBtn.focus();
    cloneBtn.click();
    assert.equal(drawer.classList.contains("hidden"), false, "Clicking #btn-clone-swarm must open #launcher-drawer");
    const escClone = new MiniEvent("keydown", { bubbles: true, cancelable: true, key: "Escape" });
    document.dispatchEvent(escClone);
    assert.equal(drawer.classList.contains("hidden"), true, "Escape must close drawer opened from Clone");
    assert.equal(topbar.hasAttribute("inert"), false, "Closing cloned drawer must clear inert");
    assert.strictEqual(
      document.activeElement,
      cloneBtn,
      "Pressing Escape after opening from Clone must restore focus to #btn-clone-swarm, not #btn-new-swarm",
    );

    // Review & Merge Drawer opened via #btn-discard-worktrees: focus management, discard confirmation, error alert & Escape focus restore
    const reviewDrawer = document.getElementById("worktree-review-drawer");
    assert.ok(reviewDrawer, "Expected #worktree-review-drawer container in DOM");
    const discardBtn = document.getElementById("btn-discard-worktrees");
    assert.ok(discardBtn && !discardBtn.classList.contains("hidden"), "Expected visible #btn-discard-worktrees");
    discardBtn.focus();
    discardBtn.click();
    await flushMicrotasks();
    assert.equal(
      reviewDrawer.classList.contains("hidden"),
      false,
      "Clicking #btn-discard-worktrees must open #worktree-review-drawer",
    );
    assert.equal(
      reviewDrawer.contains(document.activeElement),
      true,
      "Opening #worktree-review-drawer must move focus inside the drawer",
    );
    assert.equal(
      topbar.hasAttribute("inert"),
      true,
      "header.topbar must be inert while #worktree-review-drawer is open",
    );

    const requestDiscardBtn = reviewDrawer.querySelector('[data-action="review-request-discard"]');
    assert.ok(requestDiscardBtn && !requestDiscardBtn.disabled, "Expected enabled review-request-discard button");
    requestDiscardBtn.click();
    const confirmDiscardInDrawer = reviewDrawer.querySelector('[data-action="review-confirm-discard"]');
    assert.ok(confirmDiscardInDrawer, "Expected review-confirm-discard confirmation button inside drawer");

    nextToolCallResult = {
      isError: true,
      content: [{ type: "text", text: "无法清理工作树：目录被外部进程占用" }],
    };
    confirmDiscardInDrawer.click();
    await flushMicrotasks();
    await flushMicrotasks();
    assert.equal(
      reviewDrawer.classList.contains("hidden"),
      false,
      "Review drawer must remain open on discard server error",
    );
    const discardErrAlert = reviewDrawer.querySelector('.review-conflicts-box[role="alert"]');
    assert.ok(
      discardErrAlert?.textContent.includes("无法清理工作树：目录被外部进程占用"),
      "Review drawer must announce server rejection inside its own role='alert' container",
    );
    assert.equal(toastEl.hasAttribute("inert"), true, "#toast must remain inert while review drawer shows error");
    document.dispatchEvent(new MiniEvent("keydown", { bubbles: true, cancelable: true, key: "Escape" }));
    assert.equal(reviewDrawer.classList.contains("hidden"), true);
    assert.strictEqual(
      document.activeElement,
      discardBtn,
      "Pressing Escape in review drawer must restore focus to #btn-discard-worktrees",
    );

    // Preserved-worktree file chip opens #worktree-review-drawer instead of aux pane
    const wtFileChip = document.querySelector('.file-chip[data-action="review-worktree-file"]');
    assert.ok(wtFileChip, "Expected preserved-worktree file chip to use data-action='review-worktree-file'");
    wtFileChip.focus();
    wtFileChip.click();
    await flushMicrotasks();
    assert.equal(
      reviewDrawer.classList.contains("hidden"),
      false,
      "Clicking a preserved-worktree file chip must open #worktree-review-drawer",
    );
    document.dispatchEvent(new MiniEvent("keydown", { bubbles: true, cancelable: true, key: "Escape" }));
    assert.equal(reviewDrawer.classList.contains("hidden"), true);
    assert.strictEqual(
      document.activeElement,
      wtFileChip,
      "Closing review drawer opened from a file chip must restore focus to that file chip",
    );
  } finally {
    for (const id of timers) clearTimeout(id);
    for (const id of intervals) clearInterval(id);
    timers.clear();
    intervals.clear();
  }

  await runSwarmUiClonePermissionsRegressionTest(htmlPath);
}

export async function runSwarmUiClonePermissionsRegressionTest(htmlPath = DEFAULT_HTML_PATH) {
  const html = fs.readFileSync(htmlPath, "utf8");
  const { bodyHtml, scriptCode } = extractBodyAndScript(html);

  const document = new MiniDocument();
  parseHtmlInto(document, document.body, bodyHtml);

  const timers = new Set();
  const intervals = new Set();
  const windowListeners = new Map();
  const hostCalls = [];

  const mockParent = {
    postMessage(msg) {
      hostCalls.push(msg);
      if (!msg || typeof msg !== "object") return;
      if (msg.method === "ui/initialize" && msg.id !== undefined) {
        queueMicrotask(() => {
          dispatchWindowMessage({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion: "2026-01-26",
              hostInfo: { name: "magpie-clone-perm-harness", version: "1.0.0" },
              hostCapabilities: { serverTools: {}, message: {} },
              hostContext: { theme: "dark" },
            },
          });
        });
      } else if (msg.method === "tools/call" && msg.id !== undefined) {
        queueMicrotask(() => {
          dispatchWindowMessage({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              content: [],
              structuredContent: nextToolStructuredContent || {},
            },
          });
        });
      }
    },
  };

  const windowObj = {
    document,
    parent: mockParent,
    innerWidth: 1280,
    innerHeight: 800,
    _listeners: windowListeners,
    addEventListener(type, fn) {
      if (typeof fn !== "function") return;
      if (!windowListeners.has(type)) windowListeners.set(type, new Set());
      windowListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      const set = windowListeners.get(type);
      if (set) set.delete(fn);
    },
    dispatchEvent(ev) {
      const set = windowListeners.get(ev.type);
      if (set) {
        for (const fn of Array.from(set)) {
          fn.call(windowObj, ev);
        }
      }
      return !ev.defaultPrevented;
    },
    matchMedia() {
      return { matches: true };
    },
  };
  windowObj.window = windowObj;
  windowObj.self = windowObj;
  document.defaultView = windowObj;

  function dispatchWindowMessage(data) {
    const ev = new MiniEvent("message", { data, source: mockParent, origin: "" });
    windowObj.dispatchEvent(ev);
  }

  let nextToolStructuredContent = null;

  function pushToolResult(structuredContent) {
    dispatchWindowMessage({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: {
        content: [],
        structuredContent,
      },
    });
  }

  function pushStoppedSwarm({ swarmId, title, workers, allowWrite, allowShell, allowedCommands, deniedCommands }) {
    const swarm = {
      swarmId,
      title,
      status: "stopped",
      workspaceRoot: "/workspace/magpie-agy",
      createdAt: "2026-12-21T00:00:00.000Z",
      updatedAt: "2026-12-21T00:00:10.000Z",
      workers,
      board: [],
    };
    if (allowWrite !== undefined) swarm.allowWrite = allowWrite;
    if (allowShell !== undefined) swarm.allowShell = allowShell;
    if (allowedCommands !== undefined) swarm.allowedCommands = allowedCommands;
    if (deniedCommands !== undefined) swarm.deniedCommands = deniedCommands;
    dispatchWindowMessage({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: {
        content: [],
        structuredContent: {
          swarm,
          swarms: [
            {
              swarmId,
              title,
              status: "stopped",
              workerCount: workers.length,
              doneCount: 0,
              boardCount: 0,
            },
          ],
          gateway: {
            online: true,
            baseUrl: "http://127.0.0.1:3425",
            defaultModel: "codex/gpt-6.1-terra",
            models: [{ id: "codex/gpt-6.1-terra", displayName: "GPT-6.1 Terra" }],
          },
        },
      },
    });
  }

  class MockResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }

  const quietConsole = {
    debug() {},
    log() {},
    info() {},
    warn() {},
    error: (...args) => console.error(...args),
  };

  const sandbox = {
    window: windowObj,
    self: windowObj,
    globalThis: null,
    document,
    console: quietConsole,
    Event: MiniEvent,
    KeyboardEvent: MiniEvent,
    MessageEvent: MiniEvent,
    CustomEvent: MiniEvent,
    Node: MiniNode,
    Element: MiniElement,
    HTMLElement: MiniElement,
    ResizeObserver: MockResizeObserver,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    AbortController,
    AbortSignal,
    queueMicrotask,
    structuredClone,
    requestAnimationFrame(fn) {
      const id = setTimeout(() => {
        timers.delete(id);
        fn(Date.now());
      }, 0);
      timers.add(id);
      return id;
    },
    cancelAnimationFrame(id) {
      timers.delete(id);
      clearTimeout(id);
    },
    setTimeout(fn, ms) {
      const id = setTimeout(() => {
        timers.delete(id);
        fn();
      }, ms);
      timers.add(id);
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
      clearTimeout(id);
    },
    setInterval(fn, ms) {
      const id = setInterval(fn, Math.max(Number(ms) || 1000, 60000));
      intervals.add(id);
      return id;
    },
    clearInterval(id) {
      intervals.delete(id);
      clearInterval(id);
    },
  };
  sandbox.globalThis = sandbox;

  async function cloneAndVerifyLaunch({
    label,
    swarmId,
    workers,
    allowWrite,
    allowShell,
    allowedCommands,
    deniedCommands,
    presetDraftChecks,
    expectedAllowWrite,
    expectedAllowShell,
    expectedVerifyCommand,
    expectedAllowedCommands,
    expectedDeniedCommands,
  }) {
    if (presetDraftChecks) {
      const existingForm = document.querySelector("#launcher-drawer .launch-form");
      if (existingForm) {
        const wEl = existingForm.querySelector('[data-top-check="allowWrite"]');
        const modeBtn = existingForm.querySelector(
          `[data-action="set-shell-mode"][data-shell-mode="${presetDraftChecks.allowShell ? "full" : "disabled"}"]`,
        );
        if (wEl) wEl.checked = presetDraftChecks.allowWrite;
        if (modeBtn) modeBtn.click();
      }
    }

    pushStoppedSwarm({ swarmId, title: label, workers, allowWrite, allowShell, allowedCommands, deniedCommands });
    await flushMicrotasks();

    const cloneBtn = document.getElementById("btn-clone-swarm");
    assert.ok(cloneBtn, `[${label}] Expected #btn-clone-swarm on stopped swarm`);
    assert.equal(cloneBtn.classList.contains("hidden"), false, `[${label}] #btn-clone-swarm must be visible`);
    cloneBtn.click();
    await flushMicrotasks();

    const cloneToastEl = document.getElementById("toast");
    const cloneToastText = cloneToastEl ? cloneToastEl.textContent : "";

    const drawer = document.getElementById("launcher-drawer");
    assert.equal(drawer.classList.contains("hidden"), false, `[${label}] Drawer must open after clone`);
    const form = drawer.querySelector(".launch-form");
    assert.ok(form, `[${label}] Expected .launch-form in drawer`);

    const writeCheck = form.querySelector('[data-top-check="allowWrite"]');
    const activeShellModeBtn = form.querySelector('[data-action="set-shell-mode"].is-active');
    assert.ok(writeCheck && activeShellModeBtn, `[${label}] Expected allowWrite checkbox and active shell mode button`);
    assert.equal(
      writeCheck.checked,
      expectedAllowWrite,
      `[${label}] Cloned allowWrite checkbox should be ${expectedAllowWrite}`,
    );
    const expectedShellMode =
      expectedAllowedCommands && expectedAllowedCommands.length > 0
        ? "scoped"
        : expectedAllowShell
          ? "full"
          : "disabled";
    assert.equal(
      activeShellModeBtn.getAttribute("data-shell-mode"),
      expectedShellMode,
      `[${label}] Cloned shell mode button should be ${expectedShellMode}`,
    );

    const beforeLaunchCount = hostCalls.filter(
      (m) => m && m.method === "tools/call" && m.params?.name === "magpie_ui_start_swarm",
    ).length;

    const launchBtn = form.querySelector('[data-action="submit-launch"]');
    assert.ok(launchBtn, `[${label}] Expected submit-launch button`);
    launchBtn.click();
    await flushMicrotasks();
    await flushMicrotasks();

    const launchCalls = hostCalls.filter(
      (m) => m && m.method === "tools/call" && m.params?.name === "magpie_ui_start_swarm",
    );
    assert.equal(
      launchCalls.length,
      beforeLaunchCount + 1,
      `[${label}] Submitting cloned draft must invoke magpie_ui_start_swarm`,
    );
    const launchArgs = launchCalls[launchCalls.length - 1].params.arguments;
    assert.equal(
      launchArgs.allowWrite,
      expectedAllowWrite,
      `[${label}] Launch payload allowWrite must be ${expectedAllowWrite} (no permission escalation)`,
    );
    assert.equal(
      launchArgs.allowShell,
      expectedAllowShell,
      `[${label}] Launch payload allowShell must be ${expectedAllowShell} (no permission escalation)`,
    );
    const verifyInputs = Array.from(form.querySelectorAll('[data-field="verifyCommand"]'));
    if (expectedVerifyCommand !== undefined) {
      assert.equal(
        verifyInputs[0]?.value,
        expectedVerifyCommand,
        `[${label}] Cloned verifyCommand input must match expected value`,
      );
      assert.equal(
        launchArgs.workers?.[0]?.verifyCommand,
        expectedVerifyCommand || undefined,
        `[${label}] Launch payload worker verifyCommand must match expected value`,
      );
    } else if (!expectedAllowShell && (!expectedAllowedCommands || expectedAllowedCommands.length === 0)) {
      for (let i = 0; i < verifyInputs.length; i++) {
        assert.equal(
          verifyInputs[i].value,
          "",
          `[${label}] Cloned worker ${i + 1} verifyCommand must be cleared when shell is off`,
        );
        assert.equal(
          launchArgs.workers?.[i]?.verifyCommand,
          undefined,
          `[${label}] Launch payload worker ${i + 1} must omit verifyCommand when shell is off`,
        );
      }
    }
    if (expectedAllowedCommands !== undefined) {
      assert.deepEqual(
        Array.from(launchArgs.allowedCommands || []),
        expectedAllowedCommands,
        `[${label}] Launch payload allowedCommands must match cloned policy`,
      );
    }
    if (expectedDeniedCommands !== undefined) {
      assert.deepEqual(
        Array.from(launchArgs.deniedCommands || []),
        expectedDeniedCommands,
        `[${label}] Launch payload deniedCommands must match cloned policy`,
      );
    }
    return { form, launchArgs, cloneToastText };
  }

  try {
    vm.runInNewContext(scriptCode, sandbox, { filename: "assets/swarm-ui.html" });
    await flushMicrotasks();
    await flushMicrotasks();

    // 1. Read-only researcher (both permissions explicitly false)
    await cloneAndVerifyLaunch({
      label: "read-only researcher",
      swarmId: "sw_clone_ro_1",
      workers: [
        {
          name: "researcher",
          role: "researcher",
          task: "Audit auth paths without editing files",
          allowWrite: false,
          allowShell: false,
          phase: 0,
          status: "stopped",
        },
      ],
      expectedAllowWrite: false,
      expectedAllowShell: false,
    });

    // 2. Read-only researcher with decoupled verifyCommand & scoped shell policy
    await cloneAndVerifyLaunch({
      label: "read-only with historical verifyResult",
      swarmId: "sw_clone_ro_verify",
      presetDraftChecks: { allowWrite: true, allowShell: true },
      allowedCommands: ["npm test", "git status"],
      deniedCommands: ["npm test -- --watch"],
      workers: [
        {
          name: "researcher",
          role: "researcher",
          task: "Inspect failing test output only",
          allowWrite: false,
          allowShell: false,
          verifyCommand: "npm test",
          verifyResult: { ok: false, command: "npm test", exitCode: 1 },
          phase: 0,
          status: "stopped",
        },
      ],
      expectedAllowWrite: false,
      expectedAllowShell: false,
      expectedVerifyCommand: "npm test",
      expectedAllowedCommands: ["npm test", "git status"],
      expectedDeniedCommands: ["npm test -- --watch"],
    });

    // 3. Explicit uniform read-write + shell (verifyCommand preserved when allowShell=true)
    const rwShellClone = await cloneAndVerifyLaunch({
      label: "explicit uniform rw + shell",
      swarmId: "sw_clone_rw_shell",
      workers: [
        {
          name: "author",
          role: "author",
          task: "Implement fix and run tests",
          allowWrite: true,
          allowShell: true,
          verifyCommand: "npm test",
          phase: 0,
          status: "stopped",
        },
      ],
      expectedAllowWrite: true,
      expectedAllowShell: true,
    });
    assert.equal(
      rwShellClone.launchArgs.workers[0].verifyCommand,
      "npm test",
      "[explicit uniform rw + shell] verifyCommand should be preserved when allowShell is true",
    );

    // 4. Explicit uniform read-write without shell (even with historical verifyResult)
    await cloneAndVerifyLaunch({
      label: "explicit rw without shell + verifyResult",
      swarmId: "sw_clone_rw_noshell",
      workers: [
        {
          name: "author",
          role: "author",
          task: "Edit documentation only",
          allowWrite: true,
          allowShell: false,
          verifyCommand: "npm test",
          verifyResult: { ok: false, command: "npm test", exitCode: 1 },
          phase: 0,
          status: "stopped",
        },
      ],
      expectedAllowWrite: true,
      expectedAllowShell: false,
    });

    // 5. Mixed permissions: write differs across workers -> write defaults off
    await cloneAndVerifyLaunch({
      label: "mixed write permissions",
      swarmId: "sw_clone_mixed_write",
      presetDraftChecks: { allowWrite: true, allowShell: true },
      workers: [
        {
          name: "author",
          role: "author",
          task: "Edit source",
          allowWrite: true,
          allowShell: false,
          phase: 0,
          status: "stopped",
        },
        {
          name: "researcher",
          role: "researcher",
          task: "Read-only review",
          allowWrite: false,
          allowShell: false,
          phase: 0,
          status: "stopped",
        },
      ],
      expectedAllowWrite: false,
      expectedAllowShell: false,
    });

    // 6. Mixed permissions: write uniformly true, shell differs -> write preserved, shell defaults off
    await cloneAndVerifyLaunch({
      label: "mixed shell permissions",
      swarmId: "sw_clone_mixed_shell",
      workers: [
        {
          name: "author",
          role: "author",
          task: "Implement and run tests",
          allowWrite: true,
          allowShell: true,
          phase: 0,
          status: "stopped",
        },
        {
          name: "verifier",
          role: "verifier",
          task: "Static review",
          allowWrite: true,
          allowShell: false,
          phase: 1,
          status: "stopped",
        },
      ],
      expectedAllowWrite: true,
      expectedAllowShell: false,
    });

    // 7. Legacy snapshot missing permission fields (with author, filesModified, verifyCommand, verifyResult)
    const legacyClone = await cloneAndVerifyLaunch({
      label: "legacy snapshot missing permissions",
      swarmId: "sw_clone_legacy",
      presetDraftChecks: { allowWrite: true, allowShell: true },
      workers: [
        {
          name: "author",
          role: "author",
          task: "Legacy worker task",
          filesModified: ["scripts/build-ui.mjs"],
          verifyCommand: "npm test",
          verifyResult: { ok: false, command: "npm test", exitCode: 1 },
          phase: 0,
          status: "stopped",
        },
      ],
      expectedAllowWrite: false,
      expectedAllowShell: false,
    });
    assert.ok(
      legacyClone.cloneToastText.includes("已清空 1 个 Worker 的校验命令"),
      `Expected legacy clone toast to report cleared verifyCommand count, got: ${legacyClone.cloneToastText}`,
    );

    // 7b. Mixed shell permissions with multiple saved verifyCommands must NOT silently restore them and must report cleared count
    const mixedVerifyClone = await cloneAndVerifyLaunch({
      label: "mixed shell permissions with saved verifyCommands",
      swarmId: "sw_clone_mixed_shell_verify",
      workers: [
        {
          name: "author",
          role: "author",
          task: "Implement feature",
          allowWrite: true,
          allowShell: true,
          verifyCommand: "npm test",
          phase: 0,
          status: "stopped",
        },
        {
          name: "verifier",
          role: "verifier",
          task: "Run lint check",
          allowWrite: true,
          allowShell: false,
          verifyResult: { ok: true, command: "node --check scripts/build-ui.mjs", exitCode: 0 },
          phase: 1,
          status: "stopped",
        },
      ],
      expectedAllowWrite: true,
      expectedAllowShell: false,
      expectedAllowedCommands: [],
    });
    assert.ok(
      mixedVerifyClone.cloneToastText.includes("已清空 2 个 Worker 的校验命令"),
      `Expected mixed-shell clone toast to report 2 cleared verifyCommands, got: ${mixedVerifyClone.cloneToastText}`,
    );

    // 7c. Mixed allowedCommands permissions across workers must NOT silently restore allowedCommands or verifyCommand
    const mixedAllowedCmdsClone = await cloneAndVerifyLaunch({
      label: "mixed allowedCommands workers with saved verifyCommand",
      swarmId: "sw_clone_mixed_allowed_cmds",
      allowedCommands: ["npm test"],
      workers: [
        {
          name: "author",
          role: "author",
          task: "Implement feature",
          allowWrite: true,
          allowShell: false,
          allowedCommands: ["npm test"],
          verifyCommand: "npm test",
          phase: 0,
          status: "stopped",
        },
        {
          name: "researcher",
          role: "researcher",
          task: "Inspect code",
          allowWrite: true,
          allowShell: false,
          allowedCommands: [],
          phase: 1,
          status: "stopped",
        },
      ],
      expectedAllowWrite: true,
      expectedAllowShell: false,
      expectedAllowedCommands: [],
    });
    assert.ok(
      mixedAllowedCmdsClone.cloneToastText.includes("已清空 1 个 Worker 的校验命令"),
      `Expected mixed allowedCommands clone toast to report 1 cleared verifyCommand, got: ${mixedAllowedCmdsClone.cloneToastText}`,
    );

    // 7d. Two shell-enabled workers with different non-empty allowedCommands prefixes and per-worker deniedCommands
    // must default allowShell and verifyCommand off (never escalate to unrestricted shell) and preserve deny rules
    const mixedShellScopedClone = await cloneAndVerifyLaunch({
      label: "two shell-enabled workers with different prefixes and deny rules",
      swarmId: "sw_clone_mixed_shell_scoped",
      allowShell: true,
      workers: [
        {
          name: "builder",
          role: "author",
          task: "Run build tests",
          allowWrite: true,
          allowShell: true,
          allowedCommands: ["npm test"],
          deniedCommands: ["npm test -- --watch"],
          verifyCommand: "npm test",
          phase: 0,
          status: "stopped",
        },
        {
          name: "inspector",
          role: "verifier",
          task: "Check git status",
          allowWrite: true,
          allowShell: true,
          allowedCommands: ["git status"],
          deniedCommands: ["git status --ignored"],
          verifyCommand: "git status",
          phase: 1,
          status: "stopped",
        },
      ],
      expectedAllowWrite: true,
      expectedAllowShell: false,
      expectedAllowedCommands: [],
      expectedDeniedCommands: ["npm test -- --watch", "git status --ignored"],
    });
    assert.ok(
      mixedShellScopedClone.cloneToastText.includes("已清空 2 个 Worker 的校验命令"),
      `Expected mixed shell-scoped clone toast to report 2 cleared verifyCommands, got: ${mixedShellScopedClone.cloneToastText}`,
    );

    // 7e. Two shell-enabled workers with identical allowedCommands but different per-worker deniedCommands
    // must default allowShell and verifyCommand off and preserve union of deny rules
    const mixedDenyOnlyClone = await cloneAndVerifyLaunch({
      label: "two shell-enabled workers with differing per-worker deniedCommands",
      swarmId: "sw_clone_mixed_deny_only",
      allowShell: true,
      workers: [
        {
          name: "worker-a",
          role: "author",
          task: "Run tests A",
          allowWrite: true,
          allowShell: true,
          allowedCommands: ["npm test"],
          deniedCommands: ["npm test -- --watch"],
          verifyCommand: "npm test",
          phase: 0,
          status: "stopped",
        },
        {
          name: "worker-b",
          role: "verifier",
          task: "Run tests B",
          allowWrite: true,
          allowShell: true,
          allowedCommands: ["npm test"],
          deniedCommands: ["npm test -- --update"],
          verifyCommand: "npm test",
          phase: 1,
          status: "stopped",
        },
      ],
      expectedAllowWrite: true,
      expectedAllowShell: false,
      expectedAllowedCommands: [],
      expectedDeniedCommands: ["npm test -- --watch", "npm test -- --update"],
    });
    assert.ok(
      mixedDenyOnlyClone.cloneToastText.includes("已清空 2 个 Worker 的校验命令"),
      `Expected mixed deny-only clone toast to report 2 cleared verifyCommands, got: ${mixedDenyOnlyClone.cloneToastText}`,
    );

    // 7f. Uniform per-worker allowedCommands and deniedCommands (with top-level omitted) must be preserved
    await cloneAndVerifyLaunch({
      label: "uniform per-worker prefixes and deny rules",
      swarmId: "sw_clone_uniform_worker_policy",
      workers: [
        {
          name: "worker-a",
          role: "author",
          task: "Run tests A",
          allowWrite: true,
          allowShell: true,
          allowedCommands: ["npm test"],
          deniedCommands: ["rm", "git push"],
          verifyCommand: "npm test",
          phase: 0,
          status: "stopped",
        },
        {
          name: "worker-b",
          role: "verifier",
          task: "Run tests B",
          allowWrite: true,
          allowShell: true,
          allowedCommands: ["npm test"],
          deniedCommands: ["git push", "rm"],
          verifyCommand: "npm test",
          phase: 1,
          status: "stopped",
        },
      ],
      expectedAllowWrite: true,
      expectedAllowShell: false,
      expectedVerifyCommand: "npm test",
      expectedAllowedCommands: ["npm test"],
      expectedDeniedCommands: ["rm", "git push"],
    });

    // 8. Progressive shell policy controls, shared evaluateShellPolicy validation, additive default guards, and least-privilege prefix quick-fix
    const newSwarmBtn = document.getElementById("btn-new-swarm");
    assert.ok(newSwarmBtn, "Expected #btn-new-swarm button");
    newSwarmBtn.click();
    await flushMicrotasks();
    const drawerForm = document.querySelector("#launcher-drawer .launch-form");
    assert.ok(drawerForm, "Expected open .launch-form in #launcher-drawer");
    const modeDisabledBtn = drawerForm.querySelector('[data-action="set-shell-mode"][data-shell-mode="disabled"]');
    const modeScopedBtn = drawerForm.querySelector('[data-action="set-shell-mode"][data-shell-mode="scoped"]');
    const modeFullBtn = drawerForm.querySelector('[data-action="set-shell-mode"][data-shell-mode="full"]');
    const policyPanel = drawerForm.querySelector("[data-shell-policy-panel]");
    const allowlistSection = drawerForm.querySelector("[data-shell-allowlist-section]");
    const guardChipsEl = drawerForm.querySelector("[data-default-guard-chips]");
    const keepDefaultDeniedCheck = drawerForm.querySelector('[data-top-check="keepDefaultDenied"]');
    const manualAllowedInput = drawerForm.querySelector('[data-top-field="allowedCommands"]');
    const manualDeniedInput = drawerForm.querySelector('[data-top-field="deniedCommands"]');
    const manualLaunchBtn = drawerForm.querySelector('[data-action="submit-launch"]');
    assert.ok(
      modeDisabledBtn &&
        modeScopedBtn &&
        modeFullBtn &&
        policyPanel &&
        allowlistSection &&
        guardChipsEl &&
        keepDefaultDeniedCheck &&
        manualAllowedInput &&
        manualDeniedInput &&
        manualLaunchBtn,
      "Expected progressive shell policy controls in Quick Launch form",
    );

    // Zero raw API parameter names in visible labels
    const formLabels = Array.from(drawerForm.querySelectorAll("label")).map((el) => el.textContent);
    for (const labelText of formLabels) {
      assert.equal(
        labelText.includes("allowedCommands") || labelText.includes("deniedCommands"),
        false,
        `Quick Launch label must not expose raw API keys: ${labelText}`,
      );
    }

    // Reset to 2-worker DAG preset in disabled mode with default guards enabled
    modeDisabledBtn.click();
    manualAllowedInput.value = "";
    manualAllowedInput.dispatchEvent(new MiniEvent("input", { bubbles: true }));
    manualDeniedInput.value = "";
    manualDeniedInput.dispatchEvent(new MiniEvent("input", { bubbles: true }));
    if (!keepDefaultDeniedCheck.checked) {
      keepDefaultDeniedCheck.checked = true;
      keepDefaultDeniedCheck.dispatchEvent(new MiniEvent("change", { bubbles: true }));
    }
    const dagPresetBtn = drawerForm.querySelector('[data-action="preset-dag"]');
    assert.ok(dagPresetBtn, "Expected preset-dag button");
    dagPresetBtn.click();
    await flushMicrotasks();

    // Progressive disclosure: disabled hides policy panel
    assert.equal(
      policyPanel.classList.contains("hidden"),
      true,
      "Shell policy panel must be hidden when shell mode is disabled",
    );

    const workerRows = Array.from(drawerForm.querySelectorAll(".worker-draft-row"));
    assert.equal(workerRows.length, 2, "Expected 2 worker rows from preset-dag");
    const taskInputs = workerRows.map((row) => row.querySelector('[data-field="task"]'));
    const verifyInputs = workerRows.map((row) => row.querySelector('[data-field="verifyCommand"]'));
    assert.ok(taskInputs[0] && taskInputs[1] && verifyInputs[0] && verifyInputs[1]);
    taskInputs[0].value = "Implement parser refactor";
    taskInputs[1].value = "Verify parser refactor";

    // Empty verifyCommand shows muted helper note, no amber warning
    assert.ok(
      workerRows[0].querySelector(".verify-shell-note"),
      "Empty verifyCommand in disabled mode must show muted helper note",
    );
    assert.equal(
      workerRows[0].querySelector(".verify-shell-warning"),
      null,
      "Empty verifyCommand must not show amber warning banner",
    );

    // Whitespace-only verifyCommand must not trigger warning banner
    verifyInputs[0].value = "   ";
    verifyInputs[0].dispatchEvent(new MiniEvent("input", { bubbles: true }));
    assert.equal(
      workerRows[0].querySelector(".verify-shell-warning"),
      null,
      "Whitespace-only verifyCommand must not trigger warning banner",
    );
    assert.equal(
      verifyInputs[0].classList.contains("input-warning"),
      false,
      "Whitespace-only verifyCommand must not apply input-warning class",
    );

    // Populating verifyCommand on both workers while disabled shows inline warnings with least-privilege prefix button and full-shell fallback
    verifyInputs[0].focus();
    verifyInputs[0].value = "npm test";
    verifyInputs[0].dispatchEvent(new MiniEvent("input", { bubbles: true }));
    assert.equal(document.activeElement, verifyInputs[0], "Editing verifyCommand must preserve input focus");
    assert.ok(
      workerRows[0].querySelector(".verify-shell-warning"),
      "Populated verifyCommand in disabled mode must display inline warning banner",
    );
    const prefixBtn0 = workerRows[0].querySelector('[data-action="allow-verify-prefix"]');
    assert.ok(prefixBtn0, "Inline warning must include primary allow-verify-prefix quick-fix button");
    assert.equal(prefixBtn0.getAttribute("data-prefix"), "npm test");
    assert.ok(
      workerRows[0].querySelector('[data-action="enable-allow-shell"]'),
      "Inline warning must include secondary enable-allow-shell button",
    );
    assert.equal(
      verifyInputs[0].classList.contains("input-warning"),
      true,
      "Populated verifyCommand in disabled mode must highlight input with input-warning",
    );
    assert.ok(
      workerRows[1].querySelector(".verify-shell-note"),
      "Second worker with empty verifyCommand must still show muted helper note",
    );

    // Populate second worker's verifyCommand too so we test multi-worker prefix coverage
    verifyInputs[1].value = "node --check scripts/build-ui.mjs";
    verifyInputs[1].dispatchEvent(new MiniEvent("input", { bubbles: true }));
    assert.ok(
      workerRows[1].querySelector(".verify-shell-warning"),
      "Second worker with populated verifyCommand must also show inline warning",
    );

    // Preset switch + undo-preset must re-sync warning visibility with restored disabled mode and verifyCommand
    const singlePresetBtn = drawerForm.querySelector('[data-action="preset-single"]');
    assert.ok(singlePresetBtn, "Expected preset-single button");
    singlePresetBtn.click();
    await flushMicrotasks();
    const undoPresetBtn = drawerForm.querySelector('[data-action="undo-preset"]');
    assert.ok(undoPresetBtn, "Expected undo-preset button after switching preset with tasks");
    undoPresetBtn.click();
    await flushMicrotasks();

    const restoredRows = Array.from(drawerForm.querySelectorAll(".worker-draft-row"));
    assert.equal(restoredRows.length, 2, "undo-preset must restore both worker rows");
    assert.ok(
      restoredRows[0].querySelector(".verify-shell-warning") && restoredRows[1].querySelector(".verify-shell-warning"),
      "undo-preset must re-sync inline verifyCommand warnings for restored draft",
    );

    // Submitting in disabled mode must BLOCK launch and show validation errors
    const beforeBlockedCount = hostCalls.filter(
      (m) => m && m.method === "tools/call" && m.params?.name === "magpie_ui_start_swarm",
    ).length;
    manualLaunchBtn.click();
    await flushMicrotasks();
    await flushMicrotasks();
    assert.equal(
      hostCalls.filter((m) => m && m.method === "tools/call" && m.params?.name === "magpie_ui_start_swarm").length,
      beforeBlockedCount,
      "Submitting verifyCommand in disabled mode must block magpie_ui_start_swarm",
    );
    const restoredVerifyInputs = restoredRows.map((row) => row.querySelector('[data-field="verifyCommand"]'));
    assert.equal(restoredVerifyInputs[0].getAttribute("aria-invalid"), "true");
    assert.equal(restoredVerifyInputs[1].getAttribute("aria-invalid"), "true");
    const errSummary = drawerForm.querySelector(".form-error-summary");
    assert.ok(
      errSummary?.classList.contains("has-errors") && errSummary.textContent.includes("命令执行权限"),
      "Error summary must instruct user to adjust 命令执行权限 or clear 校验命令",
    );

    // 8b. Switching to scoped mode reveals both allowlist and denylist with built-in guard chips,
    // and enforces exact prefix coverage via evaluateShellPolicy
    modeScopedBtn.click();
    assert.equal(policyPanel.classList.contains("hidden"), false, "Scoped mode must reveal policy panel");
    assert.equal(allowlistSection.classList.contains("hidden"), false, "Scoped mode must reveal allowlist section");
    const chipTexts = Array.from(guardChipsEl.querySelectorAll(".shell-guard-chip")).map((el) => el.textContent);
    assert.deepEqual(
      chipTexts,
      ["rm", "sudo", "git push", "curl | sh", "Remove-Item"],
      "Built-in safety guard chips must display DEFAULT_DENIED_COMMANDS",
    );

    // Setting an unrelated prefix ("git status") must STILL warn and block submit for "npm test"
    manualAllowedInput.value = "git status";
    manualAllowedInput.dispatchEvent(new MiniEvent("input", { bubbles: true }));
    assert.equal(
      drawerForm.querySelectorAll(".verify-shell-warning").length,
      2,
      "Unrelated allowedCommands prefix must still show warnings for uncovered verifyCommands",
    );
    manualLaunchBtn.click();
    await flushMicrotasks();
    await flushMicrotasks();
    assert.equal(
      hostCalls.filter((m) => m && m.method === "tools/call" && m.params?.name === "magpie_ui_start_swarm").length,
      beforeBlockedCount,
      "Uncovered verifyCommand in scoped mode must block submission in validateDraft",
    );
    assert.ok(
      errSummary?.textContent.includes("不在当前允许命令前缀中"),
      "Uncovered verifyCommand must report localized Chinese prefix mismatch error",
    );

    // Regression 1: Unrepresentable verifyCommand containing a comma ("npm test -- --tags alpha,beta")
    // must NOT offer a prefix shortcut that would split into "npm test -- --tags alpha" and "beta"
    restoredVerifyInputs[0].value = "npm test -- --tags alpha,beta";
    restoredVerifyInputs[0].dispatchEvent(new MiniEvent("input", { bubbles: true }));
    assert.ok(
      restoredRows[0].querySelector(".verify-shell-warning"),
      "Comma-containing verifyCommand must still display inline warning",
    );
    assert.equal(
      restoredRows[0].querySelector('[data-action="allow-verify-prefix"]'),
      null,
      "Comma-containing verifyCommand must disable/omit the prefix shortcut to avoid splitting prefix boundaries",
    );
    assert.ok(
      restoredRows[0].querySelector('[data-action="enable-allow-shell"]'),
      "Comma-containing verifyCommand must still offer the full-shell fallback button",
    );
    restoredVerifyInputs[0].value = "npm test";
    restoredVerifyInputs[0].dispatchEvent(new MiniEvent("input", { bubbles: true }));
    assert.ok(
      restoredRows[0].querySelector('[data-action="allow-verify-prefix"]'),
      "Restoring representable verifyCommand must restore the prefix shortcut",
    );

    // Regression 2: Entering "git status" in prefix mode, switching to disabled, then clicking
    // the shortcut to allow "npm test" must NOT resurrect the hidden "git status" grant
    modeDisabledBtn.click();
    assert.equal(
      policyPanel.classList.contains("hidden"),
      true,
      "Switching back to disabled mode must hide policy panel",
    );
    const fixFromDisabledBtn = restoredRows[0].querySelector('[data-action="allow-verify-prefix"]');
    assert.ok(fixFromDisabledBtn, "Expected allow-verify-prefix button on worker 1 in disabled mode");
    fixFromDisabledBtn.click();
    await flushMicrotasks();
    assert.equal(
      modeScopedBtn.classList.contains("is-active"),
      true,
      "Clicking prefix shortcut from disabled mode must activate scoped mode",
    );
    assert.equal(
      manualAllowedInput.value,
      "npm test",
      "Leaving disabled mode via prefix shortcut must grant only the shown prefix and not resurrect hidden git status",
    );
    assert.equal(
      restoredRows[0].querySelector(".verify-shell-warning"),
      null,
      "Worker 1 warning must clear after granting npm test from disabled mode",
    );

    // Restore visible "git status" prefix in scoped mode to test additive prefix quick-fix
    manualAllowedInput.value = "git status";
    manualAllowedInput.dispatchEvent(new MiniEvent("input", { bubbles: true }));

    // Clicking least-privilege prefix quick-fix on worker 1 adds "npm test" and clears only worker 1's warning
    const fixBtn1 = restoredRows[0].querySelector('[data-action="allow-verify-prefix"]');
    assert.ok(fixBtn1, "Expected allow-verify-prefix button on worker 1");
    fixBtn1.click();
    await flushMicrotasks();
    assert.equal(manualAllowedInput.value, "git status, npm test");
    assert.equal(
      restoredRows[0].querySelector(".verify-shell-warning"),
      null,
      "Worker 1 warning must clear after prefix fix",
    );
    assert.equal(restoredVerifyInputs[0].getAttribute("aria-invalid"), null, "Worker 1 aria-invalid must clear");
    assert.ok(
      restoredRows[1].querySelector(".verify-shell-warning"),
      "Worker 2 must still warn until its prefix is covered",
    );

    // Clicking least-privilege prefix quick-fix on worker 2 clears remaining warning
    const fixBtn2 = restoredRows[1].querySelector('[data-action="allow-verify-prefix"]');
    assert.ok(fixBtn2, "Expected allow-verify-prefix button on worker 2");
    fixBtn2.click();
    await flushMicrotasks();
    assert.equal(drawerForm.querySelectorAll(".verify-shell-warning").length, 0);
    assert.equal(errSummary.classList.contains("has-errors"), false);

    // Adding extra blocked command "docker" with keepDefaultDenied checked merges with DEFAULT_DENIED_COMMANDS
    manualDeniedInput.value = "docker";
    manualDeniedInput.dispatchEvent(new MiniEvent("input", { bubbles: true }));
    manualLaunchBtn.click();
    await flushMicrotasks();
    await flushMicrotasks();
    const scopedCalls = hostCalls.filter(
      (m) => m && m.method === "tools/call" && m.params?.name === "magpie_ui_start_swarm",
    );
    assert.equal(scopedCalls.length, beforeBlockedCount + 1, "Launch must succeed after prefix quick-fixes");
    const scopedArgs = scopedCalls[scopedCalls.length - 1].params.arguments;
    assert.equal(scopedArgs.allowShell, false, "Scoped mode must send allowShell: false");
    assert.deepEqual(Array.from(scopedArgs.allowedCommands || []), [
      "git status",
      "npm test",
      "node --check scripts/build-ui.mjs",
    ]);
    assert.deepEqual(
      Array.from(scopedArgs.deniedCommands || []),
      ["rm", "sudo", "git push", "curl | sh", "Remove-Item", "docker"],
      "Adding custom blocked command with default guards enabled must send union with DEFAULT_DENIED_COMMANDS",
    );

    // 8c. Full mode hides allowlist section, blocks denied verifyCommand locally, and supports opting out of default guards
    newSwarmBtn.click();
    await flushMicrotasks();
    const drawerForm2 = document.querySelector("#launcher-drawer .launch-form");
    assert.ok(drawerForm2, "Expected re-opened .launch-form in #launcher-drawer");
    const modeFullBtn2 = drawerForm2.querySelector('[data-action="set-shell-mode"][data-shell-mode="full"]');
    const policyPanel2 = drawerForm2.querySelector("[data-shell-policy-panel]");
    const allowlistSection2 = drawerForm2.querySelector("[data-shell-allowlist-section]");
    const guardChipsEl2 = drawerForm2.querySelector("[data-default-guard-chips]");
    const keepDefaultDeniedCheck2 = drawerForm2.querySelector('[data-top-check="keepDefaultDenied"]');
    const manualLaunchBtn2 = drawerForm2.querySelector('[data-action="submit-launch"]');
    const rows2 = Array.from(drawerForm2.querySelectorAll(".worker-draft-row"));
    const verifyInputs2 = rows2.map((row) => row.querySelector('[data-field="verifyCommand"]'));

    modeFullBtn2.click();
    assert.equal(policyPanel2.classList.contains("hidden"), false, "Full mode must keep safety guard panel visible");
    assert.equal(allowlistSection2.classList.contains("hidden"), true, "Full mode must hide allowlist section");

    // A denied command (rm -rf tmp) is caught locally even in full mode when default guards are enabled
    verifyInputs2[0].value = "rm -rf tmp";
    verifyInputs2[0].dispatchEvent(new MiniEvent("input", { bubbles: true }));
    assert.ok(
      rows2[0].querySelector(".verify-shell-warning"),
      "Denied verifyCommand must show inline warning even in full mode",
    );
    assert.equal(
      rows2[0].querySelector('[data-action="allow-verify-prefix"]'),
      null,
      "Denied verifyCommand must not offer an ineffective prefix allowlist button",
    );
    manualLaunchBtn2.click();
    await flushMicrotasks();
    await flushMicrotasks();
    assert.equal(
      hostCalls.filter((m) => m && m.method === "tools/call" && m.params?.name === "magpie_ui_start_swarm").length,
      beforeBlockedCount + 1,
      "Denied verifyCommand must block submission locally",
    );

    // Restore valid verifyCommand, opt out of default guards, and verify payload sends only custom denylist
    verifyInputs2[0].value = "npm test";
    verifyInputs2[0].dispatchEvent(new MiniEvent("input", { bubbles: true }));
    keepDefaultDeniedCheck2.checked = false;
    keepDefaultDeniedCheck2.dispatchEvent(new MiniEvent("change", { bubbles: true }));
    assert.equal(
      guardChipsEl2.classList.contains("is-disabled"),
      true,
      "Unchecking keepDefaultDenied must visually dim default guard chips",
    );
    manualLaunchBtn2.click();
    await flushMicrotasks();
    await flushMicrotasks();
    const fullCalls = hostCalls.filter(
      (m) => m && m.method === "tools/call" && m.params?.name === "magpie_ui_start_swarm",
    );
    assert.equal(
      fullCalls.length,
      beforeBlockedCount + 2,
      "Launch must succeed in full mode after fixing verifyCommand",
    );
    const fullArgs = fullCalls[fullCalls.length - 1].params.arguments;
    assert.equal(fullArgs.allowShell, true);
    assert.equal(fullArgs.allowedCommands, undefined, "Full mode must omit allowedCommands");
    assert.deepEqual(
      Array.from(fullArgs.deniedCommands || []),
      ["docker"],
      "Opting out of default guards must send only custom deniedCommands",
    );
    assert.equal(fullArgs.workers[0].verifyCommand, "npm test");
    assert.equal(fullArgs.workers[1].verifyCommand, "node --check scripts/build-ui.mjs");

    // 9. Failed swarm retry controls (live vs disk-only), amber delivery warning toast, and clone visibility
    const closeDrawerBtn = document.getElementById("btn-new-swarm");
    if (closeDrawerBtn && closeDrawerBtn.getAttribute("aria-expanded") === "true") {
      closeDrawerBtn.click();
      await flushMicrotasks();
    }

    const liveFailedSwarm = {
      swarmId: "sw_retry_ui_live",
      title: "Live Failed Swarm",
      status: "failed",
      canRetryLive: true,
      revision: 4,
      workspaceRoot: "/tmp/magpie-retry-ui",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:01:00.000Z",
      wallTimeMs: 60000,
      board: [
        {
          seq: 1,
          timestamp: "2026-01-01T00:00:10.000Z",
          from: "api",
          to: ["@all"],
          kind: "error",
          text: "Compile failed",
        },
      ],
      workers: [
        {
          name: "schema",
          role: "author",
          phase: 0,
          status: "done",
          dependsOn: [],
          stepsExecuted: 2,
          wakeups: 1,
          tokens: { prompt: 100, completion: 50 },
        },
        {
          name: "api",
          role: "author",
          phase: 1,
          status: "failed",
          dependsOn: ["schema"],
          error: "Compile failed",
          stepsExecuted: 2,
          wakeups: 1,
          tokens: { prompt: 120, completion: 60 },
        },
        {
          name: "tests",
          role: "verifier",
          phase: 1,
          status: "failed",
          dependsOn: ["api"],
          error: "Upstream @api failed",
          stepsExecuted: 0,
          wakeups: 0,
          tokens: { prompt: 0, completion: 0 },
        },
      ],
    };

    pushToolResult({
      swarm: liveFailedSwarm,
      swarms: [
        {
          swarmId: liveFailedSwarm.swarmId,
          title: liveFailedSwarm.title,
          status: "failed",
          workerCount: 3,
          doneCount: 1,
        },
      ],
      gateway: { baseUrl: "http://127.0.0.1:3425", online: true, modelCount: 1, models: [] },
    });
    await flushMicrotasks();

    const retryTopBtn = document.getElementById("btn-retry-swarm");
    const cloneComposerBtn = document.getElementById("btn-clone-swarm");
    assert.ok(
      retryTopBtn && !retryTopBtn.classList.contains("hidden"),
      "Topbar retry button must be visible on failed swarm",
    );
    assert.equal(retryTopBtn.disabled, false, "Topbar retry button must be enabled on live failed swarm");
    assert.ok(
      cloneComposerBtn && !cloneComposerBtn.classList.contains("hidden"),
      "#btn-clone-swarm must be visible on failed swarm",
    );

    const apiRetryBtn = document.querySelector('.worker-retry-btn[data-worker="api"]');
    const testsRetryBtn = document.querySelector('.worker-retry-btn[data-worker="tests"]');
    const schemaRetryBtn = document.querySelector('.worker-retry-btn[data-worker="schema"]');
    assert.ok(apiRetryBtn, "Expected inline retry button on failed @api card");
    assert.equal(apiRetryBtn.disabled, false, "@api retry button must be enabled when upstream @schema is done");
    assert.ok(testsRetryBtn, "Expected inline retry button on cascade-failed @tests card");
    assert.equal(testsRetryBtn.disabled, true, "@tests retry button must be disabled when upstream @api is not done");
    assert.equal(schemaRetryBtn, null, "Completed @schema card must not render a retry button");

    // Sending @all on failed swarm with structured deliveryWarning must show amber warning toast
    const composerInput = document.getElementById("composer-input");
    const composerTarget = document.getElementById("composer-target");
    const composerForm = document.getElementById("composer-form");
    assert.ok(composerInput && composerTarget && composerForm);
    composerTarget.value = "@all";
    composerInput.value = "Check status";
    nextToolStructuredContent = {
      swarm: liveFailedSwarm,
      deliveryWarning: true,
      deliveryWarningMessage:
        "Broadcast @all does not wake workers on a failed swarm; use Retry to recover failed workers.",
    };
    composerForm.dispatchEvent(new MiniEvent("submit", { cancelable: true }));
    await flushMicrotasks();
    await flushMicrotasks();
    const toastEl = document.getElementById("toast");
    assert.ok(toastEl && !toastEl.classList.contains("hidden"), "Warning toast must be visible");
    assert.equal(
      toastEl.classList.contains("t-warning"),
      true,
      "Failed @all broadcast must show amber .t-warning toast",
    );
    assert.equal(
      toastEl.classList.contains("t-success"),
      false,
      "Failed @all broadcast must not show .t-success toast",
    );
    assert.ok(toastEl.textContent.includes("@all"), "Warning toast must include server non-delivery reason");

    // Clicking @api inline retry invokes magpie_ui_retry_swarm and transitions swarm to running
    const beforeRetryCalls = hostCalls.filter(
      (m) => m && m.method === "tools/call" && m.params?.name === "magpie_ui_retry_swarm",
    ).length;
    nextToolStructuredContent = {
      swarm: {
        ...liveFailedSwarm,
        status: "running",
        canRetryLive: false,
        revision: 5,
        workers: [
          liveFailedSwarm.workers[0],
          { ...liveFailedSwarm.workers[1], status: "working", error: null },
          { ...liveFailedSwarm.workers[2], status: "pending", error: null },
        ],
      },
    };
    apiRetryBtn.click();
    await flushMicrotasks();
    await flushMicrotasks();
    const retryCalls = hostCalls.filter(
      (m) => m && m.method === "tools/call" && m.params?.name === "magpie_ui_retry_swarm",
    );
    assert.equal(retryCalls.length, beforeRetryCalls + 1, "Clicking card retry must invoke magpie_ui_retry_swarm");
    assert.deepEqual(JSON.parse(JSON.stringify(retryCalls[retryCalls.length - 1].params.arguments)), {
      swarmId: "sw_retry_ui_live",
      workers: ["api"],
    });
    assert.equal(retryTopBtn.classList.contains("hidden"), true, "Topbar retry button must hide once swarm is running");
    assert.equal(
      cloneComposerBtn.classList.contains("hidden"),
      true,
      "#btn-clone-swarm must hide while swarm is running",
    );

    // Disk-only failed swarm must disable retry buttons with explanation while keeping clone button visible
    pushToolResult({
      swarm: {
        ...liveFailedSwarm,
        swarmId: "sw_retry_ui_disk",
        canRetryLive: false,
      },
    });
    await flushMicrotasks();
    assert.equal(retryTopBtn.classList.contains("hidden"), false);
    assert.equal(retryTopBtn.disabled, true, "Disk-only failed swarm must disable topbar retry button");
    assert.ok(
      retryTopBtn.getAttribute("title")?.includes("克隆"),
      "Disabled disk-only retry button must explain clone fallback",
    );
    const diskApiRetryBtn = document.querySelector('.worker-retry-btn[data-worker="api"]');
    assert.ok(
      diskApiRetryBtn && diskApiRetryBtn.disabled === true,
      "Disk-only failed swarm must disable card retry buttons",
    );
    assert.equal(
      cloneComposerBtn.classList.contains("hidden"),
      false,
      "#btn-clone-swarm must be visible on disk-only failed swarm",
    );

    // Completed swarm must also reveal #btn-clone-swarm and hide #btn-retry-swarm
    pushToolResult({
      swarm: {
        ...liveFailedSwarm,
        swarmId: "sw_retry_ui_done",
        status: "completed",
        canRetryLive: false,
        workers: liveFailedSwarm.workers.map((w) => ({ ...w, status: "done", error: null })),
      },
    });
    await flushMicrotasks();
    assert.equal(retryTopBtn.classList.contains("hidden"), true, "Completed swarm must hide topbar retry button");
    assert.equal(cloneComposerBtn.classList.contains("hidden"), false, "Completed swarm must reveal #btn-clone-swarm");
  } finally {
    for (const id of timers) clearTimeout(id);
    for (const id of intervals) clearInterval(id);
    timers.clear();
    intervals.clear();
  }
}

export async function runSwarmUiMergeStateRegressionTest(htmlPath = DEFAULT_HTML_PATH) {
  const html = fs.readFileSync(htmlPath, "utf8");
  const { bodyHtml, scriptCode } = extractBodyAndScript(html);

  const document = new MiniDocument();
  parseHtmlInto(document, document.body, bodyHtml);

  const windowListeners = new Map();
  const hostCalls = [];
  const timers = new Set();
  const intervals = new Set();
  const nextToolResponses = new Map();

  const mockParent = {
    postMessage(msg) {
      hostCalls.push(msg);
      if (!msg || typeof msg !== "object") return;
      if (msg.method === "ui/initialize" && msg.id !== undefined) {
        queueMicrotask(() => {
          dispatchWindowMessage({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion: "2026-01-26",
              hostInfo: { name: "magpie-merge-state-harness", version: "1.0.0" },
              hostCapabilities: { serverTools: {}, message: {} },
              hostContext: { theme: "dark" },
            },
          });
        });
      } else if (msg.method === "tools/call" && msg.id !== undefined) {
        const toolName = msg.params?.name;
        const handler = nextToolResponses.get(toolName);
        const result =
          typeof handler === "function" ? handler(msg.params?.arguments || {}) : { content: [], structuredContent: {} };
        queueMicrotask(() => {
          dispatchWindowMessage({
            jsonrpc: "2.0",
            id: msg.id,
            result,
          });
        });
      }
    },
  };

  const windowObj = {
    document,
    parent: mockParent,
    innerWidth: 1280,
    innerHeight: 800,
    _listeners: windowListeners,
    addEventListener(type, fn) {
      if (typeof fn !== "function") return;
      if (!windowListeners.has(type)) windowListeners.set(type, new Set());
      windowListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      const set = windowListeners.get(type);
      if (set) set.delete(fn);
    },
    dispatchEvent(ev) {
      const set = windowListeners.get(ev.type);
      if (set) {
        for (const fn of Array.from(set)) {
          fn.call(windowObj, ev);
        }
      }
      return !ev.defaultPrevented;
    },
    matchMedia() {
      return { matches: true };
    },
  };
  windowObj.window = windowObj;
  windowObj.self = windowObj;
  document.defaultView = windowObj;

  function dispatchWindowMessage(data) {
    const ev = new MiniEvent("message", { data, source: mockParent, origin: "" });
    windowObj.dispatchEvent(ev);
  }

  function pushSwarmSnapshot(swarm, mergeResult) {
    const structuredContent = {
      swarm,
      swarms: [
        {
          swarmId: swarm.swarmId,
          title: swarm.title,
          status: swarm.status,
          workerCount: (swarm.workers || []).length,
          doneCount: (swarm.workers || []).filter((w) => w.status === "done").length,
          boardCount: (swarm.board || []).length,
        },
      ],
      gateway: {
        online: true,
        baseUrl: "http://127.0.0.1:3425",
        defaultModel: "codex/gpt-6.1-terra",
        models: [{ id: "codex/gpt-6.1-terra", displayName: "GPT-6.1 Terra" }],
      },
    };
    if (mergeResult !== undefined) {
      structuredContent.mergeResult = mergeResult;
    }
    dispatchWindowMessage({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: {
        content: [],
        structuredContent,
      },
    });
  }

  class MockResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }

  const quietConsole = {
    debug() {},
    log() {},
    info() {},
    warn() {},
    error: (...args) => console.error(...args),
  };

  const sandbox = {
    window: windowObj,
    self: windowObj,
    globalThis: null,
    document,
    console: quietConsole,
    Event: MiniEvent,
    KeyboardEvent: MiniEvent,
    MessageEvent: MiniEvent,
    CustomEvent: MiniEvent,
    Node: MiniNode,
    Element: MiniElement,
    HTMLElement: MiniElement,
    ResizeObserver: MockResizeObserver,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    AbortController,
    AbortSignal,
    queueMicrotask,
    structuredClone,
    requestAnimationFrame(fn) {
      const id = setTimeout(() => {
        timers.delete(id);
        fn(Date.now());
      }, 0);
      timers.add(id);
      return id;
    },
    cancelAnimationFrame(id) {
      timers.delete(id);
      clearTimeout(id);
    },
    setTimeout(fn, ms) {
      const id = setTimeout(() => {
        timers.delete(id);
        fn();
      }, ms);
      timers.add(id);
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
      clearTimeout(id);
    },
    setInterval(fn, ms) {
      const id = setInterval(fn, Math.max(Number(ms) || 1000, 60000));
      intervals.add(id);
      return id;
    },
    clearInterval(id) {
      intervals.delete(id);
      clearInterval(id);
    },
  };
  sandbox.globalThis = sandbox;

  try {
    vm.runInNewContext(scriptCode, sandbox, { filename: "assets/swarm-ui.html" });
    await flushMicrotasks();

    const mergeBtn = document.getElementById("btn-merge");
    const discardBtn = document.getElementById("btn-discard-worktrees");
    const toastEl = document.getElementById("toast");
    const telemetryEl = document.getElementById("telemetry-region");
    const alertsAssertiveEl = document.getElementById("alerts-assertive");
    const confirmPanel = document.getElementById("stop-confirm-panel");
    assert.ok(mergeBtn && discardBtn && toastEl && telemetryEl && alertsAssertiveEl && confirmPanel);

    // 1. Stopped swarm with zero done isolated workers: hide merge, show discard
    pushSwarmSnapshot({
      swarmId: "sw_stopped_zero_done",
      title: "Stopped Zero Done",
      status: "stopped",
      workspaceRoot: "/workspace/magpie-agy",
      workers: [
        {
          name: "worker_a",
          role: "author",
          status: "stopped",
          isolatedWorktree: true,
          worktreePath: "/tmp/wt/worker_a",
          phase: 0,
        },
      ],
      board: [],
    });
    await flushMicrotasks();
    assert.equal(mergeBtn.classList.contains("hidden"), true, "Stopped swarm with 0 done workers must hide #btn-merge");
    assert.equal(
      discardBtn.classList.contains("hidden"),
      false,
      "Stopped swarm with preserved worktrees must show #btn-discard-worktrees",
    );

    // 2. Failed swarm with zero done isolated workers: hide merge, show discard
    pushSwarmSnapshot({
      swarmId: "sw_failed_zero_done",
      title: "Failed Zero Done",
      status: "failed",
      workspaceRoot: "/workspace/magpie-agy",
      workers: [
        {
          name: "verifier",
          role: "verifier",
          status: "failed",
          isolatedWorktree: true,
          worktreePath: "/tmp/wt/verifier",
          phase: 0,
        },
      ],
      board: [],
    });
    await flushMicrotasks();
    assert.equal(mergeBtn.classList.contains("hidden"), true, "Failed swarm with 0 done workers must hide #btn-merge");
    assert.equal(
      discardBtn.classList.contains("hidden"),
      false,
      "Failed swarm with preserved worktrees must show #btn-discard-worktrees",
    );

    // 3. Skipped merge summary (ok: false, conflicts: [], reason: ...) renders warning banner with reason and NO retry button
    const skippedReason = "No completed isolated workers eligible for merge; skipped: verifier (failed).";
    pushSwarmSnapshot({
      swarmId: "sw_skipped_merge",
      title: "Skipped Merge Summary",
      status: "failed",
      workspaceRoot: "/workspace/magpie-agy",
      workers: [
        {
          name: "verifier",
          role: "verifier",
          status: "failed",
          isolatedWorktree: true,
          worktreePath: "/tmp/wt/verifier",
          phase: 0,
        },
      ],
      worktreeMergeSummary: {
        ok: false,
        mergedWorkers: [],
        conflicts: [],
        filesApplied: [],
        skippedWorkers: [{ name: "verifier", status: "failed", reason: 'worker status is "failed"' }],
        reason: skippedReason,
      },
      board: [],
    });
    await flushMicrotasks();
    const skippedBanner = alertsAssertiveEl.querySelector(".banner-warning");
    assert.ok(skippedBanner, "Skipped merge must render a .banner-warning");
    assert.ok(skippedBanner.textContent.includes(skippedReason), "Skipped merge banner must display mergeObj.reason");
    assert.equal(
      alertsAssertiveEl.querySelector('[data-action="retry-merge"]'),
      null,
      "Skipped merge with empty conflicts must NOT render a retry-merge button",
    );

    // 4. Failed swarm with >= 1 done isolated worker: show BOTH merge and discard
    const failedMixedSwarm = {
      swarmId: "sw_failed_mixed",
      title: "Failed Mixed Swarm",
      status: "failed",
      workspaceRoot: "/workspace/magpie-agy",
      workers: [
        {
          name: "author",
          role: "author",
          status: "done",
          isolatedWorktree: true,
          worktreePath: "/tmp/wt/author",
          phase: 0,
        },
        {
          name: "verifier",
          role: "verifier",
          status: "failed",
          isolatedWorktree: true,
          worktreePath: "/tmp/wt/verifier",
          phase: 1,
        },
      ],
      board: [],
    };
    pushSwarmSnapshot(failedMixedSwarm);
    await flushMicrotasks();
    assert.equal(
      mergeBtn.classList.contains("hidden"),
      false,
      "Failed swarm with a done isolated worker must show #btn-merge",
    );
    assert.equal(
      discardBtn.classList.contains("hidden"),
      false,
      "Failed swarm with preserved worktrees must show #btn-discard-worktrees",
    );

    const reviewDrawer2 = document.getElementById("worktree-review-drawer");
    assert.ok(reviewDrawer2, "Expected #worktree-review-drawer in mixed swarm test");
    nextToolResponses.set("magpie_ui_preview_worktree_diff", () => ({
      content: [],
      structuredContent: {
        swarm: failedMixedSwarm,
        diffPreview: {
          ok: true,
          conflicts: [],
          totalFiles: 2,
          truncated: false,
          workers: [
            {
              name: "author",
              status: "done",
              diffStat: "src/auth.ts | 4 ++--\n1 file changed, 2 insertions(+), 2 deletions(-)",
              conflicts: [],
              files: [
                {
                  path: "src/auth.ts",
                  status: "modified",
                  binary: false,
                  patch: "@@ -1,2 +1,2 @@\n-old\n+new",
                  truncated: false,
                  omitted: false,
                  conflicts: [],
                },
              ],
            },
            {
              name: "verifier",
              status: "failed",
              diffStat: "src/test.ts | 1 +",
              conflicts: [],
              files: [
                {
                  path: "src/test.ts",
                  status: "added",
                  binary: false,
                  patch: "--- /dev/null\n+++ b/src/test.ts\n@@ -0,0 +1,1 @@\n+test",
                  truncated: false,
                  omitted: false,
                  conflicts: [],
                },
              ],
            },
          ],
        },
      },
    }));

    // 4a. Clicking #btn-merge opens the Review & Merge Drawer with inline diff & checkboxes; confirming when backend returns skipped merge shows warning toast
    nextToolResponses.set("magpie_ui_merge_worktrees", (args) => {
      assert.deepEqual(args.workers, ["author"], "Selective merge should pass only checked done worker");
      return {
        content: [],
        structuredContent: {
          swarm: {
            ...failedMixedSwarm,
            worktreeMergeSummary: {
              ok: false,
              mergedWorkers: [],
              conflicts: [],
              filesApplied: [],
              skippedWorkers: [{ name: "verifier", status: "failed" }],
              reason: skippedReason,
            },
          },
          mergeResult: {
            ok: false,
            mergedWorkers: [],
            conflicts: [],
            filesApplied: [],
            skippedWorkers: [{ name: "verifier", status: "failed" }],
            reason: skippedReason,
          },
        },
      };
    });
    mergeBtn.click();
    await flushMicrotasks();
    await flushMicrotasks();
    assert.equal(
      reviewDrawer2.classList.contains("hidden"),
      false,
      "Clicking #btn-merge must open #worktree-review-drawer",
    );
    assert.ok(reviewDrawer2.textContent.includes("src/auth.ts"), "Review drawer must render worker files");
    assert.ok(reviewDrawer2.textContent.includes("+new"), "Review drawer must render inline unified diff");
    const reqMergeBtn = reviewDrawer2.querySelector('[data-action="review-request-merge"]');
    assert.ok(reqMergeBtn && !reqMergeBtn.disabled, "Expected enabled review-request-merge button");
    reqMergeBtn.click();
    const confMergeBtn = reviewDrawer2.querySelector('[data-action="review-confirm-merge"]');
    assert.ok(confMergeBtn, "Expected review-confirm-merge button");
    confMergeBtn.click();
    await flushMicrotasks();
    await flushMicrotasks();
    assert.ok(toastEl.classList.contains("t-warning"), "Skipped merge toast must have warning variant");
    assert.ok(toastEl.textContent.includes(skippedReason), "Skipped merge toast must include mr.reason");
    assert.equal(toastEl.textContent.includes("冲突"), false, "Skipped merge toast must not mention conflicts");

    // 5. Partial merge (ok: true, non-empty skippedWorkers): partial-merge badge, banner listing skipped workers, discard stays available, merge hides
    const partialMergeResult = {
      ok: true,
      mergedWorkers: ["author"],
      conflicts: [],
      filesApplied: ["src/auth.ts", "src/session.ts"],
      skippedWorkers: [
        { name: "verifier", status: "failed", reason: 'worker status is "failed" (only "done" workers can be merged)' },
      ],
    };
    const partiallyMergedSwarm = {
      ...failedMixedSwarm,
      workers: [
        {
          name: "author",
          role: "author",
          status: "done",
          isolatedWorktree: true,
          worktreePath: null,
          phase: 0,
        },
        {
          name: "verifier",
          role: "verifier",
          status: "failed",
          isolatedWorktree: true,
          worktreePath: "/tmp/wt/verifier",
          phase: 1,
        },
      ],
      worktreeMergeSummary: partialMergeResult,
    };
    nextToolResponses.set("magpie_ui_merge_worktrees", () => ({
      content: [],
      structuredContent: {
        swarm: partiallyMergedSwarm,
        mergeResult: partialMergeResult,
      },
    }));
    const reqMergeBtn2 = reviewDrawer2.querySelector('[data-action="review-request-merge"]');
    assert.ok(reqMergeBtn2 && !reqMergeBtn2.disabled, "Expected enabled review-request-merge button for partial merge");
    reqMergeBtn2.click();
    const confMergeBtn2 = reviewDrawer2.querySelector('[data-action="review-confirm-merge"]');
    assert.ok(confMergeBtn2, "Expected review-confirm-merge button for partial merge");
    confMergeBtn2.click();
    await flushMicrotasks();
    await flushMicrotasks();

    assert.ok(toastEl.classList.contains("t-warning"), "Partial merge toast must use warning variant");
    assert.ok(toastEl.textContent.includes("部分合并"), "Partial merge toast must mention partial merge");
    const wtBadge = telemetryEl.querySelector(".badge-worktree");
    assert.ok(wtBadge?.textContent.includes("工作树部分合并"), "Telemetry badge must show 工作树部分合并");
    const partialBanner = alertsAssertiveEl.querySelector(".banner-warning");
    assert.ok(partialBanner, "Partial merge must render a warning banner");
    assert.ok(
      partialBanner.textContent.includes("@verifier"),
      "Partial merge banner must list skipped worker @verifier",
    );
    assert.equal(
      alertsAssertiveEl.querySelector('[data-action="retry-merge"]'),
      null,
      "Partial merge banner must not render retry-merge",
    );
    const inlineDiscardBtn = partialBanner.querySelector('[data-action="open-discard-confirm"]');
    assert.ok(inlineDiscardBtn, "Partial merge banner must provide inline discard action");
    assert.equal(
      mergeBtn.classList.contains("hidden"),
      true,
      "Merge button must hide once all done workers are merged",
    );
    assert.equal(
      discardBtn.classList.contains("hidden"),
      false,
      "Discard button must stay visible for skipped worktrees",
    );

    // Close drawer first before testing inline discard and #btn-discard-worktrees
    if (!reviewDrawer2.classList.contains("hidden")) {
      document.dispatchEvent(new MiniEvent("keydown", { bubbles: true, cancelable: true, key: "Escape" }));
    }

    // 6. Clicking #btn-discard-worktrees opens Review & Merge Drawer and confirming calls magpie_ui_discard_worktrees while preserving failed status
    nextToolResponses.set("magpie_ui_preview_worktree_diff", () => ({
      content: [],
      structuredContent: {
        swarm: partiallyMergedSwarm,
        diffPreview: {
          ok: true,
          conflicts: [],
          totalFiles: 1,
          truncated: false,
          workers: [
            {
              name: "verifier",
              status: "failed",
              diffStat: "src/test.ts | 1 +",
              conflicts: [],
              files: [
                {
                  path: "src/test.ts",
                  status: "added",
                  binary: false,
                  patch: "--- /dev/null\n+++ b/src/test.ts\n@@ -0,0 +1,1 @@\n+test",
                  truncated: false,
                  omitted: false,
                  conflicts: [],
                },
              ],
            },
          ],
        },
      },
    }));
    discardBtn.focus();
    discardBtn.click();
    await flushMicrotasks();
    assert.equal(
      reviewDrawer2.classList.contains("hidden"),
      false,
      "Clicking #btn-discard-worktrees must open #worktree-review-drawer",
    );
    assert.equal(
      reviewDrawer2.contains(document.activeElement),
      true,
      "Opening #worktree-review-drawer via #btn-discard-worktrees must focus inside dialog",
    );
    const reqDiscardBtn2 = reviewDrawer2.querySelector('[data-action="review-request-discard"]');
    assert.ok(reqDiscardBtn2 && !reqDiscardBtn2.disabled, "Expected review-request-discard button");
    reqDiscardBtn2.click();
    const confirmDiscardBtn2 = reviewDrawer2.querySelector('[data-action="review-confirm-discard"]');
    assert.ok(confirmDiscardBtn2, "Expected review-confirm-discard button after requesting discard");

    nextToolResponses.set("magpie_ui_discard_worktrees", (args) => {
      assert.equal(args.swarmId, "sw_failed_mixed");
      assert.deepEqual(args.workers, ["verifier"]);
      return {
        content: [],
        structuredContent: {
          swarm: {
            ...partiallyMergedSwarm,
            status: "failed",
            worktreesCleanedUp: true,
            worktreeCleanupErrors: [],
            workers: partiallyMergedSwarm.workers.map((w) => ({ ...w, worktreePath: null })),
          },
          discardResult: {
            ok: true,
            discardedWorkers: ["verifier"],
            remainingWorkers: [],
            removed: ["/tmp/wt/verifier"],
            errors: [],
          },
        },
      };
    });
    confirmDiscardBtn2.click();
    await flushMicrotasks();
    await flushMicrotasks();

    assert.equal(
      document.querySelector("header.topbar")?.hasAttribute("inert"),
      false,
      "Completing discard cleanup must clear inert on header.topbar",
    );
    assert.equal(
      Boolean(document.activeElement?.closest(".hidden")),
      false,
      "Completing discard cleanup must not leave focus on a hidden element",
    );

    assert.equal(
      discardBtn.classList.contains("hidden"),
      true,
      "Discard button must hide after remaining worktrees are cleaned up",
    );
    assert.ok(
      telemetryEl.querySelector(".badge-worktree")?.textContent.includes("工作树已清理"),
      "Telemetry badge must update to 工作树已清理 after discard",
    );
    assert.ok(
      toastEl.textContent.includes("已丢弃并清理临时隔离工作树"),
      "Discard toast on failed swarm must report worktree discard rather than stopping swarm",
    );

    // Mixed pricing (one priced worker + one unpriced worker with token counts, numeric partial total, missingUsageCalls=0)
    // must still flag missing pricing in telemetry, budget warning banner, and worker metrics even if budgetWarning is omitted.
    pushSwarmSnapshot({
      swarmId: "sw_mixed_pricing",
      title: "Mixed Pricing UI Check",
      status: "completed",
      revision: 1,
      workspaceRoot: "/tmp/magpie-mixed-pricing",
      createdAt: "2026-03-01T00:00:00.000Z",
      updatedAt: "2026-03-01T00:01:00.000Z",
      wallTimeMs: 60000,
      maxBudgetUsd: 1.0,
      estimatedCostUsd: 0.5,
      budgetExceeded: false,
      budgetStopReason: null,
      budgetWarning: null,
      usage: {
        promptTokens: 70000,
        completionTokens: 5000,
        totalTokens: 75000,
        estimatedCostUsd: 0.5,
        reportedUsageCalls: 2,
        missingUsageCalls: 0,
        unpricedCalls: 1,
      },
      board: [],
      workers: [
        {
          name: "priced",
          role: "researcher",
          model: "codex/gpt-6.2-priced",
          phase: 0,
          status: "done",
          stepsExecuted: 1,
          wakeups: 1,
          tokens: {
            prompt: 50000,
            completion: 0,
            total: 50000,
            estimatedCostUsd: 0.5,
            reportedUsageCalls: 1,
            missingUsageCalls: 0,
            unpricedCalls: 0,
          },
          lastSummary: "Priced worker done",
          filesRead: [],
          filesModified: [],
        },
        {
          name: "unpriced",
          role: "researcher",
          model: "codex/gpt-6.2-unpriced",
          phase: 0,
          status: "done",
          stepsExecuted: 1,
          wakeups: 1,
          tokens: {
            prompt: 20000,
            completion: 5000,
            total: 25000,
            estimatedCostUsd: null,
            reportedUsageCalls: 1,
            missingUsageCalls: 0,
            unpricedCalls: 1,
          },
          lastSummary: "Unpriced worker done",
          filesRead: [],
          filesModified: [],
        },
      ],
    });
    await flushMicrotasks();

    const mixedCostTelemetry = telemetryEl.querySelector('[data-telemetry="cost"]');
    assert.ok(mixedCostTelemetry, "Expected cost telemetry item for mixed-pricing swarm");
    assert.ok(
      mixedCostTelemetry.textContent.includes("$0.50+（部分计价）") && mixedCostTelemetry.textContent.includes("$1.00"),
      `Expected partial-pricing telemetry text, got: ${mixedCostTelemetry.textContent}`,
    );
    const politeAlertsEl = document.getElementById("alerts-polite");
    assert.ok(
      politeAlertsEl?.textContent.includes("预算提示") && politeAlertsEl.textContent.includes("@unpriced"),
      `Expected budget warning banner flagging @unpriced, got: ${politeAlertsEl?.textContent}`,
    );
    const unpricedCard = document
      .querySelectorAll(".worker-card")
      .find((c) => c.getAttribute("data-worker") === "unpriced");
    assert.ok(unpricedCard, "Expected worker card for @unpriced");
    const unpricedMetric = unpricedCard
      .querySelectorAll("span")
      .find((el) => el.getAttribute("data-metric") === "cost");
    assert.equal(
      unpricedMetric?.textContent,
      "费用:未计价",
      `Expected unpriced worker card to show 费用:未计价, got: ${unpricedMetric?.textContent}`,
    );
  } finally {
    for (const id of timers) clearTimeout(id);
    for (const id of intervals) clearInterval(id);
    timers.clear();
    intervals.clear();
  }
}

export async function runSwarmUiVerifyDrawerRegressionTest(htmlPath = DEFAULT_HTML_PATH) {
  const html = fs.readFileSync(htmlPath, "utf8");
  const { bodyHtml, scriptCode } = extractBodyAndScript(html);

  const document = new MiniDocument();
  parseHtmlInto(document, document.body, bodyHtml);
  const windowListeners = new Map();
  const timers = new Set();
  const intervals = new Set();
  const nextToolResponses = new Map();
  const calledTools = [];
  const copiedTexts = [];

  function dispatchWindowMessage(data) {
    const evt = new MiniEvent("message", { bubbles: false, cancelable: false, data, origin: "null" });
    evt.source = parentObj;
    for (const fn of [...(windowListeners.get("message") || [])]) {
      fn(evt);
    }
  }

  const parentObj = {
    postMessage(msg) {
      if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return;
      if (msg.method === "ui/initialize") {
        queueMicrotask(() => {
          dispatchWindowMessage({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion: msg.params?.protocolVersion || "2026-01-26",
              hostInfo: { name: "test-host", version: "1.0.0" },
              hostCapabilities: { serverTools: {} },
              hostContext: { theme: "light", displayMode: "inline" },
            },
          });
        });
        return;
      }
      if (msg.method === "tools/call" && msg.id != null) {
        const toolName = msg.params?.name || "";
        const toolArgs = msg.params?.arguments || {};
        calledTools.push({ name: toolName, args: toolArgs });
        queueMicrotask(() => {
          const responder = nextToolResponses.get(toolName);
          if (responder) nextToolResponses.delete(toolName);
          const result =
            typeof responder === "function" ? responder(toolArgs) : responder || { content: [], structuredContent: {} };
          dispatchWindowMessage({
            jsonrpc: "2.0",
            id: msg.id,
            result,
          });
        });
      }
    },
  };

  const windowObj = {
    parent: parentObj,
    document,
    innerWidth: 1280,
    innerHeight: 800,
    _listeners: windowListeners,
    addEventListener(type, fn) {
      if (typeof fn !== "function") return;
      if (!windowListeners.has(type)) windowListeners.set(type, new Set());
      windowListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      windowListeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev) {
      const set = windowListeners.get(ev.type);
      if (set) {
        for (const fn of Array.from(set)) {
          fn.call(windowObj, ev);
        }
      }
      return !ev.defaultPrevented;
    },
    matchMedia() {
      return { matches: false, addEventListener() {}, removeEventListener() {} };
    },
    navigator: {
      clipboard: {
        async writeText(text) {
          copiedTexts.push(String(text));
        },
      },
    },
  };
  windowObj.window = windowObj;
  windowObj.self = windowObj;
  document.defaultView = windowObj;

  function emitSwarmResult(swarm) {
    dispatchWindowMessage({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: {
        content: [],
        structuredContent: {
          swarm,
          swarms: [
            {
              swarmId: swarm.swarmId,
              title: swarm.title,
              status: swarm.status,
              workspaceRoot: swarm.workspaceRoot,
              workerCount: swarm.workers.length,
              boardCount: (swarm.board || []).length,
            },
          ],
          gateway: {
            online: true,
            baseUrl: "http://127.0.0.1:3425",
            defaultModel: "codex/gpt-6.2-astra",
            models: [{ id: "codex/gpt-6.2-astra", displayName: "GPT-6.2 Astra" }],
          },
        },
      },
    });
  }

  class MockResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }

  const quietConsole = {
    debug() {},
    log() {},
    info() {},
    warn() {},
    error: (...args) => console.error(...args),
  };

  const sandbox = {
    window: windowObj,
    self: windowObj,
    globalThis: null,
    document,
    navigator: windowObj.navigator,
    console: quietConsole,
    Event: MiniEvent,
    KeyboardEvent: MiniEvent,
    MessageEvent: MiniEvent,
    CustomEvent: MiniEvent,
    Node: MiniNode,
    Element: MiniElement,
    HTMLElement: MiniElement,
    ResizeObserver: MockResizeObserver,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    AbortController,
    AbortSignal,
    queueMicrotask,
    structuredClone,
    requestAnimationFrame(fn) {
      const id = setTimeout(() => {
        timers.delete(id);
        fn(Date.now());
      }, 0);
      timers.add(id);
      return id;
    },
    cancelAnimationFrame(id) {
      timers.delete(id);
      clearTimeout(id);
    },
    setTimeout(fn, ms) {
      const id = setTimeout(() => {
        timers.delete(id);
        fn();
      }, ms);
      timers.add(id);
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
      clearTimeout(id);
    },
    setInterval(fn, ms) {
      const id = setInterval(fn, Math.max(Number(ms) || 1000, 60000));
      intervals.add(id);
      return id;
    },
    clearInterval(id) {
      intervals.delete(id);
      clearInterval(id);
    },
  };
  sandbox.globalThis = sandbox;

  try {
    vm.runInNewContext(scriptCode, sandbox, { filename: "assets/swarm-ui.html" });
    await flushMicrotasks();

    const failedSwarm = {
      swarmId: "sw_verify_drawer",
      title: "Verify Drawer Regression",
      status: "failed",
      canRetryLive: true,
      workspaceRoot: "/tmp/magpie-verify-ui",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:12.000Z",
      board: [],
      workers: [
        {
          name: "api-refactor",
          role: "coder",
          model: "codex/gpt-6.2-astra",
          phase: 0,
          status: "failed",
          dependsOn: [],
          stepsExecuted: 14,
          wakeups: 3,
          tokens: { prompt: 12000, completion: 6400 },
          filesRead: ["src/auth.ts"],
          filesModified: ["src/auth.ts"],
          error:
            "Verification failed (exit code 1) for `npm test -- src/auth.test.ts`. stderr: AssertionError: expected 401 to equal 200",
          verifyResult: {
            command: "npm test -- src/auth.test.ts <img src=x onerror=alert(1)>",
            exitCode: 1,
            timedOut: true,
            durationMs: 4200,
            stderr: "FAIL src/auth.test.ts\nAssertionError: <script>alert(1)</script> expected 401 to equal 200",
            stdout: "Test Suites: 1 failed, 1 total\n<b>raw html</b>",
          },
        },
        {
          name: "downstream-blocked",
          role: "verifier",
          model: "codex/gpt-6.2-astra",
          phase: 1,
          status: "failed",
          dependsOn: ["api-refactor"],
          stepsExecuted: 0,
          wakeups: 0,
          tokens: { prompt: 0, completion: 0 },
          filesRead: [],
          filesModified: [],
          error: "Upstream failed",
          verifyResult: {
            command: "npm run lint",
            exitCode: 2,
            timedOut: false,
            durationMs: 850,
            stderr: "lint error",
            stdout: "",
          },
        },
      ],
    };

    emitSwarmResult(failedSwarm);
    await flushMicrotasks();

    const apiCard = document.querySelector('.worker-card[data-worker="api-refactor"]');
    assert.ok(apiCard, "Expected worker card for @api-refactor");

    const verifyBtn = apiCard.querySelector('[data-badge-slot="verify"]');
    assert.ok(verifyBtn, "Expected verify badge toggle on @api-refactor");
    assert.equal(verifyBtn.tagName, "BUTTON", "Verify badge must be a native <button>");
    assert.equal(verifyBtn.getAttribute("type"), "button");
    assert.equal(verifyBtn.getAttribute("aria-expanded"), "false");
    assert.ok(verifyBtn.getAttribute("aria-controls"), "Verify toggle must set aria-controls");
    assert.equal(apiCard.querySelector(".verify-drawer"), null, "Drawer should start collapsed");

    // Click to expand drawer
    verifyBtn.focus();
    verifyBtn.click();
    assert.equal(verifyBtn.getAttribute("aria-expanded"), "true");
    const drawer = apiCard.querySelector(".verify-drawer");
    assert.ok(drawer, "Expected inline .verify-drawer after clicking verify badge");
    assert.equal(drawer.id, verifyBtn.getAttribute("aria-controls"));

    // Verify drawer is positioned directly after .worker-error
    const errorEl = apiCard.querySelector(".worker-error");
    assert.ok(errorEl, "Expected .worker-error on failed worker card");
    assert.equal(
      apiCard.children.indexOf(drawer),
      apiCard.children.indexOf(errorEl) + 1,
      "Inline drawer must render directly below .worker-error",
    );

    // Verify command, timeout, exit code, duration, stderr, stdout, and XSS safety
    const cmdText = drawer.querySelector(".verify-drawer-cmd")?.textContent || "";
    assert.ok(cmdText.includes("npm test -- src/auth.test.ts <img src=x onerror=alert(1)>"));
    assert.equal(drawer.querySelector("img"), null, "Untrusted HTML in command must not be parsed as DOM");
    assert.equal(drawer.querySelector("script"), null, "Untrusted HTML in stderr must not be parsed as DOM");
    assert.equal(drawer.querySelector("b"), null, "Untrusted HTML in stdout must not be parsed as DOM");

    const metaText = drawer.querySelector(".verify-drawer-meta")?.textContent || "";
    assert.ok(metaText.includes("TIMEOUT"), "Drawer must show TIMEOUT badge when timedOut is true");
    assert.ok(metaText.includes("EXIT 1"), "Drawer must show EXIT 1 badge");
    assert.ok(metaText.includes("4.2s"), "Drawer must show formatted duration");

    const stderrText = drawer.querySelector(".verify-pane-stderr .verify-pane-pre")?.textContent || "";
    assert.ok(stderrText.includes("AssertionError: <script>alert(1)</script> expected 401 to equal 200"));
    const stdoutText = drawer.querySelector(".verify-pane-stdout .verify-pane-pre")?.textContent || "";
    assert.ok(stdoutText.includes("Test Suites: 1 failed, 1 total"));

    // Copy Error button copies formatted text and shows confirmation toast
    const copyBtn = drawer.querySelector('[data-action="copy-verify-log"]');
    assert.ok(copyBtn, "Expected Copy Error button inside drawer");
    copyBtn.click();
    await flushMicrotasks();
    assert.equal(copiedTexts.length, 1, "Copy Error must invoke navigator.clipboard.writeText");
    assert.ok(copiedTexts[0].includes("npm test -- src/auth.test.ts"));
    assert.ok(copiedTexts[0].includes("EXIT 1"));
    assert.ok(copiedTexts[0].includes("TIMEOUT"));
    assert.ok(copiedTexts[0].includes("AssertionError:"));
    assert.ok(copiedTexts[0].includes("Test Suites: 1 failed, 1 total"));
    const toastEl = document.getElementById("toast");
    assert.ok(
      toastEl?.textContent.includes("已复制 @api-refactor 的校验日志"),
      "Copy Error must show confirmation toast",
    );

    // Downstream worker with incomplete dependency must have disabled Retry Worker button
    const blockedCard = document.querySelector('.worker-card[data-worker="downstream-blocked"]');
    const blockedVerifyBtn = blockedCard.querySelector('[data-badge-slot="verify"]');
    blockedVerifyBtn.click();
    const blockedRetryBtn = blockedCard.querySelector(".verify-drawer .verify-retry-btn");
    assert.ok(blockedRetryBtn, "Expected Retry Worker button in downstream drawer");
    assert.equal(blockedRetryBtn.disabled, true, "Retry Worker must be disabled when upstream deps are incomplete");

    // Clicking Retry Worker on api-refactor calls magpie_ui_retry_swarm
    nextToolResponses.set("magpie_ui_retry_swarm", (args) => {
      assert.equal(args.swarmId, "sw_verify_drawer");
      assert.deepEqual(Array.from(args.workers), ["api-refactor"]);
      return {
        content: [],
        structuredContent: {
          swarm: {
            ...failedSwarm,
            status: "running",
            workers: failedSwarm.workers.map((w) => (w.name === "api-refactor" ? { ...w, status: "running" } : w)),
          },
        },
      };
    });
    const retryBtn = drawer.querySelector(".verify-retry-btn");
    assert.ok(retryBtn, "Expected Retry Worker button inside api-refactor drawer");
    assert.equal(retryBtn.disabled, false, "Retry Worker must be enabled for recoverable root failed worker");
    retryBtn.click();
    await flushMicrotasks();
    await flushMicrotasks();
    assert.ok(
      calledTools.some((c) => c.name === "magpie_ui_retry_swarm" && c.args.workers?.[0] === "api-refactor"),
      "Retry Worker button must invoke magpie_ui_retry_swarm for that worker",
    );

    // Click verify badge again to collapse drawer
    verifyBtn.click();
    assert.equal(verifyBtn.getAttribute("aria-expanded"), "false");
    assert.equal(apiCard.querySelector(".verify-drawer"), null, "Drawer should collapse on second toggle");
  } finally {
    for (const id of timers) clearTimeout(id);
    for (const id of intervals) clearInterval(id);
    timers.clear();
    intervals.clear();
  }
}

export async function runSwarmUiReviewDrawerPreflightRegressionTest(htmlPath = DEFAULT_HTML_PATH) {
  const html = fs.readFileSync(htmlPath, "utf8");
  const { bodyHtml, scriptCode } = extractBodyAndScript(html);

  const document = new MiniDocument();
  parseHtmlInto(document, document.body, bodyHtml);

  const timers = new Set();
  const intervals = new Set();
  const intervalCallbacks = [];
  const windowListeners = new Map();
  const calledTools = [];
  let previewHandler = null;

  const baseSwarm = {
    swarmId: "sw_review_pf",
    title: "Review Drawer Preflight Regression",
    status: "completed",
    mode: "worktree",
    workspaceRoot: "/workspace/magpie-agy",
    worktreesCleanedUp: false,
    worktreeMergeSummary: null,
    createdAt: "2026-12-23T00:00:00.000Z",
    updatedAt: "2026-12-23T00:01:00.000Z",
    workers: [
      {
        name: "core",
        role: "author",
        status: "done",
        phase: 0,
        dependsOn: [],
        isolatedWorktree: true,
        worktreePath: "/tmp/wt/core",
        filesModified: ["src/core/config.ts"],
        diffStat: "src/core/config.ts | 4 ++--",
      },
      {
        name: "auth",
        role: "author",
        status: "done",
        phase: 1,
        dependsOn: ["core"],
        isolatedWorktree: true,
        worktreePath: "/tmp/wt/auth",
        filesModified: ["src/auth/session.ts", "src/api/routes.ts"],
        diffStat: "src/auth/session.ts | 10 +++++---\nsrc/api/routes.ts | 5 ++---",
      },
      {
        name: "api",
        role: "author",
        status: "done",
        phase: 1,
        dependsOn: [],
        isolatedWorktree: true,
        worktreePath: "/tmp/wt/api",
        filesModified: ["src/api/routes.ts", "src/api/large.ts"],
        diffStat: "src/api/routes.ts | 6 +++---\nsrc/api/large.ts | 90 +++",
      },
    ],
    board: [],
  };

  let nextPollSwarm = baseSwarm;
  const deferredResponses = [];

  const mockParent = {
    postMessage(msg) {
      if (!msg || typeof msg !== "object") return;
      if (msg.method === "ui/initialize" && msg.id !== undefined) {
        queueMicrotask(() => {
          dispatchWindowMessage({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion: "2026-01-26",
              hostInfo: { name: "magpie-a11y-harness", version: "1.0.0" },
              hostCapabilities: { serverTools: {}, message: {} },
              hostContext: { theme: "dark" },
            },
          });
        });
      } else if (msg.method === "tools/call" && msg.id !== undefined) {
        const toolName = msg.params?.name;
        const toolArgs = msg.params?.arguments || {};
        calledTools.push({ name: toolName, args: toolArgs });
        if (toolName === "magpie_ui_preview_worktree_diff" && previewHandler) {
          const out = previewHandler(toolArgs, (result) => {
            dispatchWindowMessage({
              jsonrpc: "2.0",
              id: msg.id,
              result,
            });
          });
          if (out !== "__DEFERRED__") {
            queueMicrotask(() => {
              dispatchWindowMessage({
                jsonrpc: "2.0",
                id: msg.id,
                result: out,
              });
            });
          }
          return;
        }
        queueMicrotask(() => {
          dispatchWindowMessage({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              content: [],
              structuredContent: {
                swarm: nextPollSwarm,
                swarms: [
                  {
                    swarmId: nextPollSwarm.swarmId,
                    title: nextPollSwarm.title,
                    status: nextPollSwarm.status,
                    workerCount: nextPollSwarm.workers.length,
                    doneCount: nextPollSwarm.workers.filter((w) => w.status === "done").length,
                    boardCount: 0,
                  },
                ],
                gateway: {
                  online: true,
                  baseUrl: "http://127.0.0.1:3425",
                  defaultModel: "codex/gpt-6.1-terra",
                  models: [{ id: "codex/gpt-6.1-terra", displayName: "GPT-6.1 Terra" }],
                },
              },
            },
          });
        });
      }
    },
  };

  const windowObj = {
    document,
    parent: mockParent,
    innerWidth: 1280,
    innerHeight: 800,
    _listeners: windowListeners,
    addEventListener(type, fn) {
      if (typeof fn !== "function") return;
      if (!windowListeners.has(type)) windowListeners.set(type, new Set());
      windowListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      const set = windowListeners.get(type);
      if (set) set.delete(fn);
    },
    dispatchEvent(ev) {
      const set = windowListeners.get(ev.type);
      if (set) {
        for (const fn of Array.from(set)) fn.call(windowObj, ev);
      }
      return !ev.defaultPrevented;
    },
    matchMedia() {
      return { matches: true };
    },
  };
  windowObj.window = windowObj;
  windowObj.self = windowObj;
  document.defaultView = windowObj;

  function dispatchWindowMessage(data) {
    windowObj.dispatchEvent(new MiniEvent("message", { data, source: mockParent, origin: "" }));
  }

  function pushToolResult(structuredContent) {
    dispatchWindowMessage({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: { content: [], structuredContent },
    });
  }

  const sandbox = {
    window: windowObj,
    self: windowObj,
    globalThis: null,
    document,
    console: { debug() {}, log() {}, info() {}, warn() {}, error: (...a) => console.error(...a) },
    Event: MiniEvent,
    MessageEvent: MiniEvent,
    KeyboardEvent: MiniEvent,
    ResizeObserver: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
    URL,
    URLSearchParams,
    setTimeout(fn, ms) {
      const id = setTimeout(() => {
        timers.delete(id);
        fn();
      }, ms);
      timers.add(id);
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
      clearTimeout(id);
    },
    setInterval(fn, ms) {
      const entry = { fn, ms, cleared: false };
      intervalCallbacks.push(entry);
      const id = setInterval(() => {}, 60_000);
      entry.id = id;
      intervals.add(id);
      return id;
    },
    clearInterval(id) {
      intervals.delete(id);
      for (const entry of intervalCallbacks) {
        if (entry.id === id) entry.cleared = true;
      }
      clearInterval(id);
    },
    requestAnimationFrame(fn) {
      fn();
      return 1;
    },
    cancelAnimationFrame() {},
    navigator: { clipboard: { writeText: async () => {} } },
    HTMLElement: MiniElement,
    Node: MiniNode,
  };
  sandbox.globalThis = sandbox;

  const waitMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function makeFullPreview(overrides = {}) {
    return {
      ok: false,
      conflicts: [
        {
          file: "src/api/routes.ts",
          reason: "worker-overlap",
          workers: ["auth", "api"],
        },
      ],
      totalFiles: 5,
      truncated: true,
      workers: [
        {
          name: "core",
          status: "done",
          diffStat: "src/core/config.ts | 4 ++--",
          conflicts: [],
          files: [
            {
              path: "src/core/config.ts",
              status: "modified",
              binary: false,
              patch: "--- a/src/core/config.ts\n+++ b/src/core/config.ts\n@@ -1,1 +1,1 @@\n+export const core = true;",
              truncated: false,
              omitted: false,
              conflicts: [],
            },
          ],
        },
        {
          name: "auth",
          status: "done",
          diffStat: "src/auth/session.ts | 10 +++++---",
          conflicts: [{ file: "src/api/routes.ts", reason: "worker-overlap", workers: ["auth", "api"] }],
          files: [
            {
              path: "src/auth/session.ts",
              status: "modified",
              binary: false,
              patch: "--- a/src/auth/session.ts\n+++ b/src/auth/session.ts\n@@ -1,1 +1,1 @@\n+validateSession();",
              truncated: false,
              omitted: false,
              conflicts: [],
            },
            {
              path: "src/api/routes.ts",
              status: "modified",
              binary: false,
              patch: "--- a/src/api/routes.ts\n+++ b/src/api/routes.ts\n@@ -1,1 +1,1 @@\n+authRoute();",
              truncated: false,
              omitted: false,
              conflicts: [{ file: "src/api/routes.ts", reason: "worker-overlap", workers: ["auth", "api"] }],
            },
          ],
        },
        {
          name: "api",
          status: "done",
          diffStat: "src/api/routes.ts | 6 +++---",
          conflicts: [{ file: "src/api/routes.ts", reason: "worker-overlap", workers: ["auth", "api"] }],
          files: [
            {
              path: "src/api/routes.ts",
              status: "modified",
              binary: false,
              patch: "--- a/src/api/routes.ts\n+++ b/src/api/routes.ts\n@@ -1,1 +1,1 @@\n+apiRoute();",
              truncated: false,
              omitted: false,
              conflicts: [{ file: "src/api/routes.ts", reason: "worker-overlap", workers: ["auth", "api"] }],
            },
            {
              path: "src/api/large.ts",
              status: "added",
              binary: false,
              patch: null,
              truncated: true,
              omitted: true,
              truncationReason: "budget-exhausted",
              conflicts: [],
            },
          ],
        },
      ],
      ...overrides,
    };
  }

  function computeMockPreflight(workersList) {
    const set = new Set(workersList || []);
    const conflicts = [];
    if (set.has("auth") && set.has("api")) {
      conflicts.push({
        file: "src/api/routes.ts",
        reason: "worker-overlap",
        workers: ["auth", "api"],
      });
    }
    if (set.has("auth") && !set.has("core")) {
      conflicts.push({
        file: "*",
        reason: "unmerged-dependency",
        workers: ["auth"],
        missingDependencies: ["core"],
      });
    }
    return {
      ok: conflicts.length === 0,
      preflightOnly: true,
      conflicts,
      totalFiles: 5,
      truncated: false,
      workers: Array.from(set).map((name) => ({
        name,
        status: "done",
        diffStat: "",
        conflicts: conflicts.filter((c) => c.workers.includes(name)),
        files: [],
        truncated: false,
      })),
    };
  }

  try {
    vm.runInNewContext(scriptCode, sandbox, { filename: "swarm-ui-review-preflight.js" });
    await flushMicrotasks();
    await flushMicrotasks();

    pushToolResult({
      swarm: baseSwarm,
      swarms: [
        {
          swarmId: baseSwarm.swarmId,
          title: baseSwarm.title,
          status: baseSwarm.status,
          workerCount: 3,
          doneCount: 3,
          boardCount: 0,
        },
      ],
      gateway: { online: true, baseUrl: "http://127.0.0.1:3425", defaultModel: "codex/gpt-6.1-terra", models: [] },
    });
    await flushMicrotasks();

    const drawer = document.getElementById("worktree-review-drawer");
    const mergeBtn = document.getElementById("btn-merge");
    assert.ok(drawer && mergeBtn, "Expected #worktree-review-drawer and #btn-merge");

    // 1. Preview load failure: red 预检失败 badge + retry button, NEVER green 预检通过
    previewHandler = () => ({
      isError: true,
      content: [{ type: "text", text: "模拟后端预览超时" }],
    });
    mergeBtn.click();
    await flushMicrotasks();
    await waitMs(150);
    await flushMicrotasks();

    const headerSlot = drawer.querySelector('[data-review-slot="header-status"]');
    assert.ok(headerSlot, "Expected keyed header-status slot");
    assert.ok(headerSlot.textContent.includes("预检失败"), "Failed preview must render red 预检失败 badge");
    assert.equal(headerSlot.textContent.includes("预检通过"), false, "Failed preview must never render 预检通过");
    assert.equal(headerSlot.querySelector(".badge-pass"), null, "Failed preview must not render green .badge-pass");
    const retryPreviewBtn = drawer.querySelector('[data-action="review-retry-preview"]');
    assert.ok(retryPreviewBtn, "Failed preview must render an explicit retry button");

    // 2. Retry succeeds -> initial selection [core, auth, api] reports worker-overlap
    previewHandler = (args) => {
      if (args.preflightOnly) {
        return {
          content: [],
          structuredContent: { swarm: baseSwarm, diffPreview: computeMockPreflight(args.workers) },
        };
      }
      return { content: [], structuredContent: { swarm: baseSwarm, diffPreview: makeFullPreview() } };
    };
    retryPreviewBtn.click();
    await flushMicrotasks();
    await flushMicrotasks();
    assert.ok(
      headerSlot.textContent.includes("1 项预检冲突"),
      "Initial all-worker selection must show 1 overlap conflict",
    );
    assert.ok(drawer.querySelector('[data-review-slot="alerts"]')?.textContent.includes("多 Worker 修改重叠"));

    // 3. Uncheck @api -> clears stale worker-overlap and updates badge to 预检通过, keeping @api visible in sidebar
    const apiCheckbox = drawer.querySelector('input[data-action="review-toggle-worker"][data-worker="api"]');
    assert.ok(apiCheckbox?.checked, "Expected checked @api checkbox");
    apiCheckbox.checked = false;
    apiCheckbox.dispatchEvent(new MiniEvent("click", { bubbles: true }));
    await waitMs(150);
    await flushMicrotasks();

    assert.ok(
      calledTools.some(
        (c) =>
          c.name === "magpie_ui_preview_worktree_diff" &&
          c.args.preflightOnly === true &&
          Array.isArray(c.args.workers) &&
          c.args.workers.length === 2 &&
          c.args.workers.includes("core") &&
          c.args.workers.includes("auth"),
      ),
      "Unchecking @api must call preflightOnly for ['core', 'auth']",
    );
    assert.ok(headerSlot.textContent.includes("预检通过"), "Unchecking overlapping @api must update badge to 预检通过");
    assert.ok(headerSlot.querySelector(".badge-pass"), "Badge must be green .badge-pass when selection is clean");
    assert.equal(
      drawer.querySelector('[data-review-slot="alerts"]')?.textContent.trim(),
      "",
      "Overlap alert must clear",
    );
    assert.ok(
      drawer.querySelector('input[data-action="review-toggle-worker"][data-worker="api"]'),
      "Unchecked @api worker must remain visible in sidebar",
    );

    // 4. Uncheck @core -> reports unmerged-dependency for remaining checked @auth
    const coreCheckbox = drawer.querySelector('input[data-action="review-toggle-worker"][data-worker="core"]');
    assert.ok(coreCheckbox?.checked, "Expected checked @core checkbox");
    coreCheckbox.checked = false;
    coreCheckbox.dispatchEvent(new MiniEvent("click", { bubbles: true }));
    await waitMs(150);
    await flushMicrotasks();

    assert.ok(headerSlot.textContent.includes("1 项预检冲突"), "Unchecking upstream @core must show 1 conflict");
    const alertsText = drawer.querySelector('[data-review-slot="alerts"]')?.textContent || "";
    assert.ok(alertsText.includes("存在未合并的上游依赖"), "Conflict banner must report unmerged-dependency");
    assert.ok(alertsText.includes("@core"), "Conflict banner must mention missing @core dependency");
    const checkCoreAction = drawer.querySelector('[data-action="review-check-worker"][data-worker="core"]');
    assert.ok(checkCoreAction, "Conflict banner must offer quick-action to check @core");

    // 5. Out-of-order stale preflight responses are ignored
    previewHandler = (args, resolve) => {
      if (args.preflightOnly) {
        deferredResponses.push({ args, resolve });
        return "__DEFERRED__";
      }
      return { content: [], structuredContent: { swarm: baseSwarm, diffPreview: makeFullPreview() } };
    };
    // Toggle 1: check @core (would be clean)
    checkCoreAction.click();
    await waitMs(150);
    // Toggle 2: check @api (has overlap)
    const apiCheckbox2 = drawer.querySelector('input[data-action="review-toggle-worker"][data-worker="api"]');
    apiCheckbox2.checked = true;
    apiCheckbox2.dispatchEvent(new MiniEvent("click", { bubbles: true }));
    await waitMs(150);
    assert.equal(deferredResponses.length, 2, "Expected 2 in-flight preflight requests");
    // Resolve second (newer) request first, then resolve first (stale) request
    deferredResponses[1].resolve({
      content: [],
      structuredContent: { swarm: baseSwarm, diffPreview: computeMockPreflight(deferredResponses[1].args.workers) },
    });
    await flushMicrotasks();
    assert.ok(headerSlot.textContent.includes("1 项预检冲突"), "Newer response must apply overlap conflict");
    deferredResponses[0].resolve({
      content: [],
      structuredContent: { swarm: baseSwarm, diffPreview: computeMockPreflight(deferredResponses[0].args.workers) },
    });
    await flushMicrotasks();
    assert.ok(
      headerSlot.textContent.includes("1 项预检冲突"),
      "Stale earlier preflight response must be ignored and not overwrite newer conflicts",
    );

    // 6. Incremental slot updates preserve scrollTop and focus across background renderAll() polls
    const sidebarEl = drawer.querySelector('[data-review-slot="sidebar"]');
    const diffCodeEl = drawer.querySelector(".review-diff-code");
    assert.ok(sidebarEl && diffCodeEl, "Expected .review-sidebar and .review-diff-code");
    sidebarEl.scrollTop = 140;
    diffCodeEl.scrollTop = 280;
    diffCodeEl.focus();
    assert.strictEqual(document.activeElement, diffCodeEl);

    nextPollSwarm = { ...baseSwarm, updatedAt: "2026-12-23T00:02:00.000Z" };
    pushToolResult({
      swarm: nextPollSwarm,
      swarms: [
        {
          swarmId: nextPollSwarm.swarmId,
          title: nextPollSwarm.title,
          status: nextPollSwarm.status,
          workerCount: 3,
          doneCount: 3,
          boardCount: 0,
        },
      ],
      gateway: { online: true, baseUrl: "http://127.0.0.1:3425", defaultModel: "codex/gpt-6.1-terra", models: [] },
    });
    await flushMicrotasks();
    await flushMicrotasks();

    assert.strictEqual(
      drawer.querySelector('[data-review-slot="sidebar"]'),
      sidebarEl,
      "Background poll must keep the same .review-sidebar DOM node",
    );
    assert.strictEqual(
      drawer.querySelector(".review-diff-code"),
      diffCodeEl,
      "Background poll must keep the same .review-diff-code DOM node",
    );
    assert.equal(sidebarEl.scrollTop, 140, "Background poll must preserve .review-sidebar scrollTop");
    assert.equal(diffCodeEl.scrollTop, 280, "Background poll must preserve .review-diff-code scrollTop");
    assert.strictEqual(document.activeElement, diffCodeEl, "Background poll must preserve active keyboard focus");

    // Close drawer before testing deep-link omitted file auto-fetch
    document.dispatchEvent(new MiniEvent("keydown", { bubbles: true, cancelable: true, key: "Escape" }));
    assert.equal(drawer.classList.contains("hidden"), true);

    // 7. Deep-link to budget-omitted file via review-worktree-file auto-fetches single-file diff, with retry on failure
    let singleFileAttempts = 0;
    previewHandler = (args) => {
      if (args.preflightOnly) {
        return {
          content: [],
          structuredContent: { swarm: baseSwarm, diffPreview: computeMockPreflight(args.workers) },
        };
      }
      if (args.file === "src/api/large.ts") {
        singleFileAttempts += 1;
        if (singleFileAttempts === 1) {
          return { isError: true, content: [{ type: "text", text: "单文件差异读取失败" }] };
        }
        return {
          content: [],
          structuredContent: {
            swarm: baseSwarm,
            diffPreview: {
              ok: true,
              conflicts: [],
              totalFiles: 1,
              truncated: false,
              file: "src/api/large.ts",
              workers: [
                {
                  name: "api",
                  status: "done",
                  conflicts: [],
                  files: [
                    {
                      path: "src/api/large.ts",
                      status: "added",
                      binary: false,
                      patch:
                        "--- /dev/null\n+++ b/src/api/large.ts\n@@ -0,0 +1,2 @@\n+export const big = 42;\n+export const ok = true;",
                      truncated: false,
                      omitted: false,
                      conflicts: [],
                    },
                  ],
                },
              ],
            },
          },
        };
      }
      return { content: [], structuredContent: { swarm: baseSwarm, diffPreview: makeFullPreview() } };
    };

    const largeChip = document.querySelector(
      '.file-chip[data-action="review-worktree-file"][data-worker-name="api"][data-file-path="src/api/large.ts"]',
    );
    assert.ok(largeChip, "Expected review-worktree-file chip for src/api/large.ts");
    largeChip.click();
    await flushMicrotasks();
    await flushMicrotasks();
    await flushMicrotasks();

    assert.equal(
      singleFileAttempts,
      1,
      "Deep-linking an omitted file must automatically trigger a single-file diff fetch",
    );
    const retryFileBtn = drawer.querySelector('[data-action="review-retry-file"]');
    assert.ok(retryFileBtn, "Failed single-file diff fetch must render an explicit retry button");
    retryFileBtn.click();
    await flushMicrotasks();
    await flushMicrotasks();

    assert.equal(singleFileAttempts, 2, "Clicking retry-file button must re-fetch the omitted file diff");
    assert.ok(
      drawer.querySelector('[data-review-slot="diff"]')?.textContent.includes("+export const big = 42;"),
      "Retried single-file diff must render the returned patch",
    );

    // Close drawer before testing incomplete/empty/partial/state-mismatched preview & preflight responses
    document.dispatchEvent(new MiniEvent("keydown", { bubbles: true, cancelable: true, key: "Escape" }));
    assert.equal(drawer.classList.contains("hidden"), true);

    // 8. Empty preview & preflight ({ ok: true, workers: [], conflicts: [], totalFiles: 0 }) with 3 completed worktrees
    // must NOT reuse stale snapshot state or show green 预检通过 / 已选 3 / 3
    previewHandler = (args) => ({
      content: [],
      structuredContent: {
        swarm: baseSwarm,
        diffPreview: {
          ok: true,
          ...(args.preflightOnly ? { preflightOnly: true } : {}),
          workers: [],
          conflicts: [],
          totalFiles: 0,
          truncated: false,
        },
      },
    });
    mergeBtn.click();
    await flushMicrotasks();
    await waitMs(150);
    await flushMicrotasks();

    const emptyHeaderSlot = drawer.querySelector('[data-review-slot="header-status"]');
    const emptyAlertsSlot = drawer.querySelector('[data-review-slot="alerts"]');
    const emptyFooterSlot = drawer.querySelector('[data-review-slot="footer"]');
    assert.ok(emptyHeaderSlot?.textContent.includes("预检失败"), "Empty preview/preflight must render red 预检失败");
    assert.equal(
      emptyHeaderSlot?.textContent.includes("预检通过"),
      false,
      "Empty preview/preflight must never render 预检通过",
    );
    assert.equal(
      emptyHeaderSlot?.querySelector(".badge-pass"),
      null,
      "Empty preview/preflight must not render .badge-pass",
    );
    assert.equal(
      emptyFooterSlot?.textContent.includes("已选 3 / 3"),
      false,
      "Empty preview must not reuse stale snapshot count (已选 3 / 3)",
    );
    assert.ok(
      emptyFooterSlot?.textContent.includes("已选 0 / 0 个工作树（0 个已完成可合并）"),
      `Empty preview footer must reflect 0 returned worktrees, got: ${emptyFooterSlot?.textContent}`,
    );
    assert.equal(
      drawer.querySelector('[data-action="review-request-merge"]')?.disabled,
      true,
      "Merge button must be disabled when preview returns empty workers",
    );
    assert.ok(
      emptyAlertsSlot?.textContent.includes("@core") &&
        emptyAlertsSlot?.textContent.includes("@auth") &&
        emptyAlertsSlot?.textContent.includes("@api") &&
        emptyAlertsSlot?.textContent.includes("刷新"),
      `Empty preview alert must report missing worktrees and prompt for refresh, got: ${emptyAlertsSlot?.textContent}`,
    );
    const emptyRefreshBtn = emptyAlertsSlot?.querySelector('[data-action="review-retry-preview"]');
    assert.ok(emptyRefreshBtn, "Empty preview alert must provide a refresh action button");

    // 9. Partially missing preflight (full preview has 3 workers, preflight returns only 2: core & auth, missing api)
    previewHandler = (args) => {
      if (args.preflightOnly) {
        return {
          content: [],
          structuredContent: {
            swarm: baseSwarm,
            diffPreview: {
              ok: true,
              preflightOnly: true,
              conflicts: [],
              totalFiles: 3,
              truncated: false,
              workers: [
                { name: "core", status: "done", diffStat: "", conflicts: [], files: [], truncated: false },
                { name: "auth", status: "done", diffStat: "", conflicts: [], files: [], truncated: false },
              ],
            },
          },
        };
      }
      return { content: [], structuredContent: { swarm: baseSwarm, diffPreview: makeFullPreview() } };
    };
    emptyRefreshBtn.click();
    await flushMicrotasks();
    await flushMicrotasks();

    assert.ok(
      emptyHeaderSlot?.textContent.includes("预检失败"),
      "Partially missing preflight must render red 预检失败",
    );
    assert.equal(
      emptyHeaderSlot?.textContent.includes("预检通过"),
      false,
      "Partially missing preflight must never render 预检通过",
    );
    assert.ok(
      emptyAlertsSlot?.textContent.includes("@api") && emptyAlertsSlot?.textContent.includes("刷新"),
      `Partially missing preflight alert must name missing @api and prompt for refresh, got: ${emptyAlertsSlot?.textContent}`,
    );
    assert.ok(
      emptyAlertsSlot?.querySelector('[data-action="review-refresh"]'),
      "Partially missing preflight alert must provide a review-refresh button",
    );
    assert.equal(
      drawer.querySelector('[data-action="review-request-merge"]')?.disabled,
      true,
      "Merge button must be disabled when preflight result is incomplete",
    );

    // 10. Partially missing in BOTH full preview and preflight (only core & auth returned, api missing)
    const partialFull = makeFullPreview({
      ok: true,
      conflicts: [],
      totalFiles: 3,
      workers: makeFullPreview().workers.filter((w) => w.name !== "api"),
    });
    previewHandler = (args) => {
      if (args.preflightOnly) {
        return {
          content: [],
          structuredContent: {
            swarm: baseSwarm,
            diffPreview: {
              ok: true,
              preflightOnly: true,
              conflicts: [],
              totalFiles: 3,
              truncated: false,
              workers: [
                { name: "core", status: "done", diffStat: "", conflicts: [], files: [], truncated: false },
                { name: "auth", status: "done", diffStat: "", conflicts: [], files: [], truncated: false },
              ],
            },
          },
        };
      }
      return { content: [], structuredContent: { swarm: baseSwarm, diffPreview: partialFull } };
    };
    const partialRefreshBtn = emptyAlertsSlot?.querySelector('[data-action="review-refresh"]');
    assert.ok(partialRefreshBtn);
    partialRefreshBtn.click();
    await flushMicrotasks();
    await waitMs(150);
    await flushMicrotasks();

    assert.ok(
      emptyHeaderSlot?.textContent.includes("预检失败"),
      "Partially missing full preview must render red 预检失败",
    );
    assert.equal(
      emptyHeaderSlot?.textContent.includes("预检通过"),
      false,
      "Partially missing full preview must never render 预检通过",
    );
    assert.equal(
      emptyFooterSlot?.textContent.includes("已选 3 / 3"),
      false,
      "Partially missing full preview must not show stale 已选 3 / 3",
    );
    assert.ok(
      emptyAlertsSlot?.textContent.includes("@api") && emptyAlertsSlot?.textContent.includes("刷新"),
      `Partially missing full preview alert must mention @api and prompt for refresh, got: ${emptyAlertsSlot?.textContent}`,
    );
    assert.equal(
      drawer.querySelector('[data-action="review-request-merge"]')?.disabled,
      true,
      "Merge button must be disabled when full preview is missing expected worktrees",
    );

    // 11. Worker state mismatch in preflight (api status drifted from done -> failed) must be rejected with refresh prompt
    previewHandler = (args) => {
      if (args.preflightOnly) {
        return {
          content: [],
          structuredContent: {
            swarm: baseSwarm,
            diffPreview: {
              ok: true,
              preflightOnly: true,
              conflicts: [],
              totalFiles: 5,
              truncated: false,
              workers: [
                { name: "core", status: "done", diffStat: "", conflicts: [], files: [], truncated: false },
                { name: "auth", status: "done", diffStat: "", conflicts: [], files: [], truncated: false },
                { name: "api", status: "failed", diffStat: "", conflicts: [], files: [], truncated: false },
              ],
            },
          },
        };
      }
      return { content: [], structuredContent: { swarm: baseSwarm, diffPreview: makeFullPreview() } };
    };
    const stateRetryBtn = emptyAlertsSlot?.querySelector('[data-action="review-retry-preview"]');
    assert.ok(stateRetryBtn, "Expected review-retry-preview button on incomplete full preview");
    stateRetryBtn.click();
    await flushMicrotasks();
    await flushMicrotasks();

    assert.ok(
      emptyHeaderSlot?.textContent.includes("预检失败"),
      "Worker status drift in preflight must render red 预检失败",
    );
    assert.equal(
      emptyHeaderSlot?.textContent.includes("预检通过"),
      false,
      "Worker status drift in preflight must never render 预检通过",
    );
    assert.ok(
      emptyAlertsSlot?.textContent.includes("@api") &&
        emptyAlertsSlot?.textContent.includes("done -> failed") &&
        emptyAlertsSlot?.textContent.includes("刷新"),
      `Worker status drift alert must report state change and prompt for refresh, got: ${emptyAlertsSlot?.textContent}`,
    );
    assert.equal(
      drawer.querySelector('[data-action="review-request-merge"]')?.disabled,
      true,
      "Merge button must be disabled when worker status drifted in preflight",
    );
  } finally {
    for (const id of timers) clearTimeout(id);
    for (const id of intervals) clearInterval(id);
    timers.clear();
    intervals.clear();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  runSwarmUiKeyboardRegressionTest()
    .then(() => runSwarmUiMergeStateRegressionTest())
    .then(() => runSwarmUiVerifyDrawerRegressionTest())
    .then(() => runSwarmUiReviewDrawerPreflightRegressionTest())
    .then(() => {
      console.log(
        "[ui-a11y-test] OK: polling reorder focus/expansion, member removal focus fallback, Escape drawer focus return, preset undo, clone permission preservation, merge state/banner alignment, inline verification log drawer, and review drawer selection preflight/slot updates verified.",
      );
    })
    .catch((err) => {
      console.error("[ui-a11y-test] FAILED:", err?.stack ? err.stack : err);
      process.exit(1);
    });
}
