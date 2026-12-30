#!/usr/bin/env node
/** Run against the unmodified desktop build, with an isolated browser profile and loopback origin. */
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { delimiter, extname, join, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { isDirectRun, normalizeCliArgs, REPO_ROOT } from "./lib.mjs";

export const viewports = [[1440, 900], [1280, 800], [1024, 768]];
export const themes = ["light", "dark"];
const CENTER_LIMIT_PX = 4; // Acceptance prompt, layout symmetry.
const STEP_TIMEOUT_MS = 12_000; // Bound CDP responses and DOM readiness independently.
const BROWSER_LAUNCH_TIMEOUT_MS = 30_000; // Cold CI Linux runners may need >12s for first Chromium binary launch.
const POLL_MS = 40; // Probe readiness without delaying transitions that already completed.
const LOOPBACK = "127.0.0.1";
const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json",
  ".webmanifest": "application/manifest+json", ".svg": "image/svg+xml", ".webp": "image/webp", ".png": "image/png",
  ".jpg": "image/jpeg", ".ico": "image/x-icon", ".woff2": "font/woff2", ".mp4": "video/mp4", ".wasm": "application/wasm",
};

function browserPath(explicit) {
  const candidates = explicit ? [explicit] : [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    ...[process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA].filter(Boolean)
      .map(base => join(base, "Google/Chrome/Application/chrome.exe")),
    ...(process.env.PATH ?? "").split(delimiter).flatMap(dir =>
      ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "chrome.exe"].map(bin => join(dir, bin))),
  ];
  const file = candidates.find(p => statSync(p, { throwIfNoEntry: false })?.isFile());
  if (!file) throw new Error(`No Chrome/Chromium binary found${explicit ? ` at ${explicit}` : ""}. Set --chrome <path> or CHROME_PATH.`);
  return resolve(file);
}

function demoEndpoint(dist) {
  if (!existsSync(join(dist, "index.html"))) throw new Error(`Missing ${dist}/index.html. Build first: pnpm --dir apps/desktop build`);
  // Older bundles compare the server to one exact literal. Never boot a non-demo transport.
  const index = readFileSync(join(dist, "index.html"), "utf8");
  const scripts = [...index.matchAll(/<script\b[^>]*\bsrc=["']\/?(assets\/[\w.-]+\.js)["']/g)];
  const bundles = scripts.map(([, name]) => ({ name, js: readFileSync(join(dist, name), "utf8") }));
  const server = ["demo://pocket", "demo://local"].find(url => bundles.some(({ js }) => js.includes(url)));
  if (!server) throw new Error("No supported demo session in desktop build. Refusing a live connection.");
  // A non-pausing CDP logpoint on the demo RPC dispatcher proves the click sent a wake.
  // A changed DOM flag alone is insufficient. Never rewrite or intercept a request or response.
  const probes = bundles.flatMap(({ name, js }) => demoProbes(js).map(location => ({ name, ...location })));
  return { server, probes };
}

export function demoProbes(js) {
  const probes = [];
  const methods = [...js.matchAll(/async\s+call\s*\(([^)]*)\)\s*\{/g)];
  for (const [i, match] of methods.entries()) {
    // The transport's call() may be followed by client code containing the same strings.
    // Require actual dispatch comparisons against this method's second argument.
    const params = match[1].split(",").map(part => part.trim());
    if (params.length !== 3) continue;
    const start = match.index + match[0].length;
    const body = js.slice(start, methods[i + 1]?.index);
    const branches = new Set();
    for (const [, param, rpc] of body.matchAll(/\bif\s*\(\s*(?:String\(\s*)?([\w$]+)\s*\)?\s*===\s*["']([\w.]+)["']/g)) {
      if (param === params[1]) branches.add(rpc);
    }
    if (!["session.events", "terminal.read", "session.wake"].every(rpc => branches.has(rpc))) continue;
    const lines = js.slice(0, start).split("\n");
    probes.push({ lineNumber: lines.length - 1, columnNumber: lines.at(-1).length });
  }
  return probes;
}

async function serve(dist) {
  const root = realpathSync(dist);
  const server = createServer((req, res) => {
    try {
      if (req.method !== "GET" || req.headers.host !== `${LOOPBACK}:${server.address().port}`) return res.writeHead(403).end();
      const path = decodeURIComponent(new URL(req.url, `http://${LOOPBACK}`).pathname);
      const file = realpathSync(join(root, path === "/" ? "index.html" : path));
      if (!file.startsWith(root + sep) || !statSync(file).isFile()) throw new Error("Invalid asset");
      res.writeHead(200, { "Content-Type": MIME[extname(file)] ?? "application/octet-stream",
        "Content-Security-Policy": "connect-src 'self' data: blob:; img-src 'self' data: blob:; media-src 'self' data: blob:" });
      createReadStream(file).on("error", () => res.destroy()).pipe(res);
    } catch { res.writeHead(404).end(); }
  });
  await new Promise((ok, fail) => server.once("error", fail).listen(0, LOOPBACK, ok));
  return server;
}

async function until(label, probe, timeoutMs = STEP_TIMEOUT_MS) {
  const end = performance.now() + timeoutMs;
  do {
    const ready = await probe();
    if (ready) return ready;
    await delay(POLL_MS);
  } while (performance.now() < end);
  throw new Error(`Timed out waiting for ${label}`);
}

async function connect(browser, dir, onEvent) {
  let launchError;
  browser.once("error", error => { launchError = error; });
  const socketUrl = await until("the isolated Chrome debugging endpoint", async () => {
    if (launchError) throw launchError;
    if (browser.exitCode !== null || browser.signalCode) throw new Error(`Chrome exited at startup (${browser.exitCode ?? browser.signalCode})`);
    const file = join(dir, "DevToolsActivePort");
    if (!existsSync(file)) return;
    const port = Number(readFileSync(file, "utf8").split("\n")[0]);
    if (!port) return;
    const pages = await fetch(`http://${LOOPBACK}:${port}/json/list`, { signal: AbortSignal.timeout(STEP_TIMEOUT_MS) }).then(r => r.json());
    return pages.find(p => p.type === "page" && p.url === "about:blank")?.webSocketDebuggerUrl;
  }, BROWSER_LAUNCH_TIMEOUT_MS);
  const ws = new WebSocket(socketUrl);
  const pending = new Map();
  let sequence = 0;
  const failAll = () => {
    for (const request of pending.values()) request.reject(new Error("Chrome disconnected"));
    pending.clear();
  };
  ws.onclose = failAll;
  ws.onmessage = event => {
    const { id, error, result, method, params } = JSON.parse(event.data);
    if (!id) return onEvent(method, params);
    const request = pending.get(id);
    if (!request) return;
    pending.delete(id);
    if (error) request.reject(new Error(error.message));
    else request.resolve(result);
  };
  await new Promise((ok, fail) => {
    const timer = setTimeout(() => { ws.close(); fail(new Error("Chrome socket timed out")); }, STEP_TIMEOUT_MS);
    ws.onopen = () => { clearTimeout(timer); ok(); };
    ws.onerror = () => { clearTimeout(timer); fail(new Error("Chrome socket error")); failAll(); };
  });
  const send = (method, params = {}) => new Promise((res, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, STEP_TIMEOUT_MS);
    pending.set(id, { resolve: v => { clearTimeout(timer); res(v); }, reject: e => { clearTimeout(timer); reject(e); } });
    ws.send(JSON.stringify({ id, method, params }));
  });
  return { send, close: () => ws.close() };
}

// Executed before application scripts. Observe even error toasts removed between clicks.
function bootstrap(server, theme) {
  localStorage.clear();
  sessionStorage.clear();
  localStorage.setItem("herdr-pocket-client-session-v1", JSON.stringify({ server, lastServer: server,
    deviceName: "UI QA", deviceId: "demo-viewer", token: "demo" }));
  localStorage.setItem("herdr-pocket-client-prefs-v1", JSON.stringify({ theme, onboarding: "done", tutorialStatus: 2, h5LayoutMode: "desktop" }));
  const toast = '.toast-item,[role="alert"],[data-testid="toast"]';
  const report = el => {
    const text = el.textContent?.trim();
    if (text) window.qaToast(JSON.stringify({ text, error: el.matches(".error,[data-tone=error]") }));
  };
  new MutationObserver(records => {
    for (const record of records) {
      for (const node of [record.target, ...record.addedNodes]) {
        const el = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
        const parent = el?.closest(toast);
        if (parent) report(parent);
        else if (node !== record.target) el?.querySelectorAll(toast).forEach(report);
      }
    }
  }).observe(document, { childList: true, subtree: true, characterData: true });
}

// Browser-side measurements, in CSS pixels. Do not round subpixel intersections away.
function measure(selector) {
  const visible = el => el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) && el.getClientRects().length;
  const rect = el => {
    const { left, right, top, bottom } = el.getBoundingClientRect();
    const x = (left + right) / 2, y = (top + bottom) / 2;
    const target = document.elementFromPoint(x, y);
    const name = el.dataset.testid || el.ariaLabel || el.title || el.textContent.trim() || el.className;
    let clipped = false;
    for (let p = el.parentElement; p; p = p.parentElement) {
      const style = getComputedStyle(p);
      const r = p.getBoundingClientRect();
      if ((style.overflowX !== "visible" && (left < r.left || right > r.right)) ||
          (style.overflowY !== "visible" && (top < r.top || bottom > r.bottom))) clipped = true;
    }
    return { name, text: el.textContent.trim(), left, right, top, bottom, x, y, clipped, hit: el.contains(target), coveredBy: target?.classList.value };
  };
  if (selector) {
    const el = [...document.querySelectorAll(selector)].find(visible);
    if (!el || el.matches(':disabled,[aria-disabled="true"]')) return null;
    el.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
    // At a fractional scroll boundary the nearest edge can still be clipped. Scroll to the
    // middle of the actual list and remeasure; the same strict hit and clipping gate applies.
    if (rect(el).clipped) el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
    return rect(el);
  }
  const bars = [...document.querySelectorAll(".v3-asst-topbar")].filter(visible);
  if (bars.length !== 1) throw new Error(`Expected one visible assistant topbar, found ${bars.length}`);
  const bar = bars[0];
  const center = bar.querySelector(":scope > .v3-asst-topbar-left > .v3-asst-switcher");
  const tools = bar.querySelector(":scope > .v3-asst-topbar-right");
  if (!center || !visible(center) || !tools || !visible(tools) || bar.querySelectorAll(".v3-asst-switcher").length !== 1 ||
      bar.querySelector(".v3-asst-topbar-sep,.radio-hud-readout")) throw new Error("Expected one left switcher and right tools");
  const groups = [...tools.querySelectorAll(':scope > .v3-asst-tools[role="group"]')];
  const actions = groups.flatMap(group => [...group.querySelectorAll(":scope > button")]);
  const order = [".v3-asst-call", '[data-testid="assistant-open-tasks-btn"]', '[data-testid="assistant-profile-toggle"]',
    '[data-testid="assistant-inline-config-btn"]', '[aria-haspopup="menu"]'];
  if (groups.length !== 2 || actions.length !== order.length || !order.every((selector, i) =>
    actions[i].matches(selector) && actions[i].parentElement === groups[i < 3 ? 0 : 1])) throw new Error("Unexpected action groups");
  const pureIconBar = center.dataset.pureIconBar === "1" || tools.dataset.pureIconBar === "1";
  const divider = tools.querySelector(":scope > .v3-asst-tool-divider")?.getBoundingClientRect();
  if (!pureIconBar && (divider?.width !== 1 || divider.height !== 14 || groups[0].getBoundingClientRect().right > divider.left ||
      groups[1].getBoundingClientRect().left < divider.right)) throw new Error("Missing or misplaced tool divider");
  const bounds = bar.getBoundingClientRect();
  const wideLabels = !pureIconBar && innerWidth >= 780 && bounds.width >= 680;
  for (const key of center.querySelectorAll("button")) {
    const label = key.querySelector(".v3-asst-tab-label");
    if (!key.ariaLabel || !label || !!visible(label) !== wideLabels || label.textContent !== key.ariaLabel ||
        (wideLabels && key.scrollWidth > key.clientWidth)) throw new Error("Missing or clipped view label");
  }
  const controls = 'button,a[href],input,select,[role="button"],[role="tab"],[role="switch"],[role="menuitem"],[tabindex="0"]';
  const items = [...bar.querySelectorAll(controls)].filter(el => {
    const ancestor = el.parentElement.closest(controls);
    return visible(el) && (!ancestor || !bar.contains(ancestor));
  }).map(rect);
  const tabs = [...center.querySelectorAll("button")].filter(visible).map(rect);
  const selected = center.querySelector('button[aria-pressed="true"]');
  const highlight = center.querySelector('.v3-asst-switcher-droplet[data-visible="1"]');
  const activeKey = selected && rect(selected);
  const indicator = pureIconBar ? activeKey : (highlight && rect(highlight));
  const avatarEl = document.querySelector('[data-testid="assistant-stage-profile"] .asst-bighead-frame') ??
    document.querySelector('[data-testid="assistant-stage-profile"]');
  const avatar = avatarEl && visible(avatarEl) ? rect(avatarEl) : null;
  const inset = getComputedStyle(bar);
  const overlay = document.documentElement.matches('[data-titlebar="overlay"]:not([data-fullscreen])');
  const windowInset = overlay ? parseFloat(inset.getPropertyValue("--tl-safe-left") || "88") : 0;
  const brand = [...document.querySelectorAll(".v3-brand button")].filter(visible);
  const safeLeft = Math.max(bounds.left, windowInset, ...brand.map(key => key.getBoundingClientRect().right));
  const banner = document.querySelector(".pk-quota-alert-dock.is-assistant .pk-quota-alert-card");
  const notice = banner && visible(banner) ? {
    box: rect(banner), buttons: [...banner.querySelectorAll("button")].filter(visible).map(rect),
    avoid: [...document.querySelectorAll(".v3-asst-topbar,.asst-stage-caption,.asst-bighead-frame,.ap-dock,.v3-asst-body > .v3-dot-card,.v3-asst-body > .v3-dot-drawer,.v3-asst-center .asst-stage-lower")].filter(visible).map(rect),
  } : null;
  const docking = { tools: rect(tools), notice, safeLeft, start: bounds.left + parseFloat(inset.paddingLeft),
    end: bounds.right - parseFloat(inset.paddingRight), actionCount: actions.filter(visible).length,
    restored: !!tools.querySelector(':scope > [data-testid="assistant-pip-restore-btn"]') };
  // In a collision the portrait stays full size and centers in the remaining area. Use the
  // actual phone and drawer edges, independently of the portrait's own CSS/padding.
  const body = avatarEl?.closest('.v3-asst-body[data-anchor-fit="compact-safe"]:not(.is-exclusive)');
  const right = body?.querySelector(":scope > :is(.v3-dot-drawer,.v3-dot-card,.v3-asst-inline-browser)");
  const left = body?.querySelector(":scope > .ap-dock");
  const phoneGapPx = 16; // ASSISTANT_PHONE_GAP
  const safeTrack = body && (right || left) ? {
    left: left ? left.getBoundingClientRect().right + phoneGapPx : bar.getBoundingClientRect().left,
    right: (right ?? bar).getBoundingClientRect()[right ? "left" : "right"],
  } : null;
  return { bar: rect(bar), center: rect(center), avatar, safeTrack, items, tabs, activeKey, indicator, docking, width: innerWidth, height: innerHeight, theme: document.documentElement.dataset.theme };
}

export function auditGeometry({ width, height, bar, center, items, docking, tabs }) {
  const inside = r => r.left >= 0 && r.right <= width && r.top >= 0 && r.bottom <= height &&
    r.left < r.right && r.top < r.bottom && !r.clipped;
  if (!inside(bar) || !inside(center) || center.left < bar.left || center.right > bar.right) throw new Error(`clipped bar or center: ${JSON.stringify({ bar, center })}`);
  let offset = Math.abs(center.left + center.right - bar.left - bar.right) / 2;
  if (docking) {
    const { tools, notice, safeLeft, start, end, actionCount, restored } = docking;
    if (notice) {
      const { box, buttons, avoid } = notice;
      if (!inside(box) || buttons.some(button => !inside(button) || !button.hit)) throw new Error("clipped or obstructed quota notice");
      for (const r of avoid) {
        if (box.left < r.right && r.left < box.right && box.top < r.bottom && r.top < box.bottom)
          throw new Error("quota notice overlaps " + r.name.slice(0, 48));
      }
    }
    if (!inside(tools) || tools.right > bar.right || tools.top < bar.top || tools.bottom > bar.bottom ||
        center.top < bar.top || center.bottom > bar.bottom || !(center.left >= safeLeft && center.right < tools.left))
      throw new Error("unsafe left navigation or right tools");
    const midpoint = (bar.left + bar.right) / 2;
    // The full desktop toolbar reserves 14px per edge before window insets.
    const edgePadding = 14;
    if (Math.max(safeLeft - bar.left + center.right - center.left, tools.right - tools.left) + edgePadding <= (bar.right - bar.left) / 2 &&
        (center.right > midpoint || tools.left < midpoint)) throw new Error("occupied drag region");
    offset = Math.max(Math.abs(center.left - start), Math.abs(tools.right - end),
      Math.abs(center.top + center.bottom - bar.top - bar.bottom) / 2,
      Math.abs(tools.top + tools.bottom - bar.top - bar.bottom) / 2);
    if (!(offset < 1)) throw new Error(`topbar docking offset ${offset}px`);
    if (actionCount !== (bar.right - bar.left <= 480 ? 3 : 5) || items.length !== tabs.length + actionCount + Number(restored))
      throw new Error("Unexpected topbar action count");
  } else if (offset > CENTER_LIMIT_PX) throw new Error(`center offset ${offset}px exceeds ${CENTER_LIMIT_PX}px`);
  if (!items.some(r => r.left >= center.right)) throw new Error("Missing topbar side controls");
  for (const [i, a] of items.entries()) {
    if (!inside(a) || a.left < bar.left || a.right > bar.right || a.top < bar.top || a.bottom > bar.bottom)
      throw new Error(`clipped control ${JSON.stringify(a)}`);
    if (!a.hit) throw new Error(`obstructed control ${JSON.stringify(a)}`);
    for (const b of items.slice(i + 1)) {
      const area = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) *
        Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
      if (area !== 0) throw new Error(`overlap ${area}px²: ${a.name} / ${b.name}`);
    }
  }
  return { offset, controls: items.length, pairs: items.length * (items.length - 1) / 2 };
}

// Sample only the requested surface (or its actual dialog shell), never a spinner, hover, or child button.
// Start before mouse-down so a transient nested modal cannot be missed by the eventual DOM check.
export function observeInteraction(selector, modal = ".pk-modal,.pk-dialog") {
  let modalAdded = document.querySelectorAll(modal).length;
  const observe = records => {
    for (const record of records) {
      for (const node of record.addedNodes) if (node.nodeType === Node.ELEMENT_NODE) {
        modalAdded += Number(node.matches(modal)) + node.querySelectorAll(modal).length;
      }
      if (record.type === "attributes" && (record.target.matches(modal) || /\bpk-(?:modal|dialog)\b/.test(record.oldValue ?? ""))) modalAdded++;
    }
  };
  const observer = new MutationObserver(observe);
  observer.observe(document, { subtree: true, childList: true, attributeFilter: ["class"], attributeOldValue: true });
  const records = new Map();
  const motionEvents = [];
  const eventTypes = ["transitionrun", "transitionend", "transitioncancel", "animationstart", "animationend", "animationcancel"];
  const logMotion = e => {
    if (selector && e.target.matches(selector)) motionEvents.push({ type: e.type, property: e.propertyName ?? e.animationName, elapsed: e.elapsedTime });
  };
  for (const name of eventTypes) document.addEventListener(name, logMotion, true);
  let request;
  const sample = () => {
    request = requestAnimationFrame(sample);
    const nodes = selector && document.querySelectorAll(selector);
    if (!nodes?.length) return;
    for (const target of nodes) for (const animation of target.getAnimations()) {
      if (!(animation instanceof CSSTransition || animation instanceof CSSAnimation)) continue;
      const effect = animation.effect;
      const { duration, progress, iterations } = effect.getComputedTiming();
      if (!Number.isFinite(duration) || iterations !== 1 || !(progress > 0 && progress < 1)) continue;
      let info = records.get(animation);
      if (!info) {
        const keys = effect.getKeyframes();
        const property = ["transform", "translate", "scale", "opacity", "width", "height", "clipPath", "gridTemplateColumns"]
          .find(key => new Set(keys.map(f => f[key])).size > 1);
        if (!property) continue;
        info = { kind: animation.constructor.name, property, duration, completed: false, intermediate: false, frames: 0 };
        records.set(animation, info);
        animation.finished.then(() => { info.completed = true; }, () => {});
      }
      const value = getComputedStyle(target)[info.property];
      if (!info.frames++) info.first = value;
      else if (info.first !== value) { info.intermediate = true; info.last = value; }
    }
  };
  request = requestAnimationFrame(sample);
  window.finishQaProbe = () => {
    cancelAnimationFrame(request);
    observe(observer.takeRecords());
    observer.disconnect();
    for (const name of eventTypes) document.removeEventListener(name, logMotion, true);
    return { modalAdded, motionEvents, modalCount: document.querySelectorAll(modal).length, motion: [...records.values()] };
  };
}

// Run in the page. Observe the same sidebar row and its actual conversation across the wake.
// Use the semantic boundary (the first awake frame), never a guessed network delay.
export function observeDormant(rowSelector) {
  const visible = el => el?.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
    el.getClientRects().length > 0 && el.getBoundingClientRect().width > 0;
  const find = selector => [...document.querySelectorAll(selector)].find(visible);
  const snapshot = () => {
    const header = find(".v3-tabs-right");
    const controls = [...header?.querySelectorAll('button,a,[role="button"],[role="menuitem"]') ?? []];
    const recovery = controls.filter(el => el.matches(".is-restore-alert,.srec-trigger") ||
      el.querySelector(".lucide-rotate-ccw") ||
      /恢复|历史会话归档/.test([el.textContent, el.title, el.ariaLabel, el.dataset.tooltip].join(" ")));
    const rows = [...document.querySelectorAll(rowSelector)].filter(visible);
    const row = rows[0];
    const iconImg = row?.querySelector("img.vendor-icon, .vendor-icon img");
    const iconHost = row?.querySelector(".vendor-icon[data-agent-harness]");
    const vendor = visible(iconImg) && iconImg.naturalWidth > 0
      ? new URL(iconImg.currentSrc).pathname.split("/").pop()
      : visible(iconHost) && (visible(iconHost.querySelector("svg")) || Boolean(iconHost.textContent?.trim()))
        ? (iconHost.dataset.agentHarness ?? "")
        : "";
    const title = row?.querySelector(".v3-agent-title");
    const column = find(".agent-chat .t3-chat-column");
    const user = column?.querySelector(".bubble-row.user .user-msg-body");
    const assistant = column?.querySelector(".t3-assistant-body");
    const input = find(".composer-textarea-stage textarea");
    const rect = input?.getBoundingClientRect();
    const hit = rect && document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
    return {
      header: Boolean(header && controls.length), recovery: recovery.length,
      strip: Boolean(find('[data-testid="sidebar-sleeping-sessions"]')) ||
        /休眠会话\s*[·•]|点进即恢复/.test(document.querySelector(".v3-sidebar")?.innerText ?? ""),
      rows: rows.length, dormant: row?.dataset.dormant, selected: Boolean(row?.classList.contains("selected")),
      title: visible(title) ? title.innerText.trim() : row?.title,
      vendor,
      blocked: Boolean(row?.querySelector('.v3-need,.si-need,.blocked,[aria-label*="需要你"]') || row?.innerText.includes("需要你")),
      waking: Boolean(find('[data-testid="agent-dormant-waking"]')),
      history: Boolean(visible(user) && visible(assistant) && user.innerText.includes("角色模型") && assistant.innerText.includes("角色映射")),
      editable: Boolean(input && !input.matches(":disabled,[aria-disabled=true]") && !input.readOnly && hit === input),
    };
  };
  const states = [];
  const start = performance.now();
  let previous, request;
  const sample = () => {
    const state = snapshot();
    const key = JSON.stringify(state);
    if (key !== previous) {
      states.push({ ...state, elapsedMs: performance.now() - start });
      previous = key;
    }
    return state;
  };
  const tick = () => { sample(); request = requestAnimationFrame(tick); };
  window.qaWakeCalls = [];
  window.qaWake = { snapshot, finish: () => {
    cancelAnimationFrame(request);
    sample();
    return { states, calls: window.qaWakeCalls, ...window.finishQaProbe() };
  } };
  tick();
  return states[0];
}

export function auditDormant({ states, calls, modalCount, modalAdded }) {
  const first = states[0], last = states.at(-1);
  if (!first || states.some(s => !s.header || s.recovery !== 0 || s.strip)) throw new Error("manual recovery control or missing workbench header");
  if (modalCount !== 0 || modalAdded !== 0) throw new Error("dialog appeared during dormant wake");
  if (states.some(s => s.rows !== 1 || !s.title?.includes("模型角色与思考适配") || (s.vendor !== "omp.webp" && s.vendor !== "omp") || s.blocked))
    throw new Error("native dormant row lost its title, harness icon or idle status");
  if (first.dormant !== "true" || first.selected || first.history || last.dormant !== "false" || !last.selected || last.waking)
    throw new Error("expected a dormant → active transition on the selected row");
  const awake = states.findIndex(s => s.dormant === "false");
  if (states.slice(awake).some(s => s.dormant !== "false")) throw new Error("dormant state regressed after wake");
  const ready = states.findIndex(s => s.selected && s.history);
  if (states.some(s => s.waking && !s.history)) throw new Error("chat history unavailable while waking");
  if (ready < 0 || ready > awake || !last.history) throw new Error("chat history missing at wake completion");
  if (states.some(s => (s.waking || s.selected && s.history) && !s.editable)) throw new Error("composer locked during wake");
  if (calls.length !== 1 || calls[0].method !== "session.wake" || calls[0].agent !== "dev-mac/hc:t5")
    throw new Error("expected one session.wake for the clicked agent");
}

export async function withWakeObserver(send, location, run) {
  await send("Debugger.enable");
  let handle;
  try {
    handle = await send("Debugger.setBreakpointByUrl", {
      ...location,
      condition: '(arguments[1] === "session.wake" && window.qaWakeCalls.push({method: arguments[1], agent: arguments[2]?.agent}), false)',
    });
    if (handle.locations.length !== 1) throw new Error("Could not observe the live demo RPC dispatcher");
    return await run();
  } finally {
    // Disabling the domain does not discard URL breakpoints across page navigations.
    try {
      if (handle?.breakpointId) await send("Debugger.removeBreakpoint", { breakpointId: handle.breakpointId });
    } finally { await send("Debugger.disable"); }
  }
}

export function auditMotion(records, requireTransition = false) {
  if (!records.some(m => (!requireTransition || m.kind === "CSSTransition") &&
    Number.isFinite(m.duration) && m.duration > 0 && m.completed && m.intermediate &&
    /^(?:opacity|transform|translate|scale|width|height|clipPath|gridTemplateColumns)$/.test(m.property))) {
    throw new Error("no completed CSS motion with distinct intermediate frames");
  }
}

export function auditDrawer({ modalCount, modalAdded, rightAligned, inside, changed }) {
  if (modalCount !== 0 || modalAdded !== 0) throw new Error(`nested modal in drawer (present ${modalCount}, observed ${modalAdded})`);
  if (!rightAligned || !inside || !changed) throw new Error("expected a new visible panel inside the right drawer");
}

// Generic bars keep their historical tolerance. The three assistant tabs have a stricter, exclusive bound.
export function auditAssistantStageClickFlash({
  stageUserSelect,
  dropVeilFlashed,
  nonCollapsedSelectionCount,
  blueFlashFrames,
  minStageOpacity,
}) {
  if (stageUserSelect !== "none") throw new Error(`expected stage user-select: none, got ${stageUserSelect}`);
  if (dropVeilFlashed) throw new Error("unexpected blue drop veil flashed during intra-window click/drag");
  if (nonCollapsedSelectionCount > 0) throw new Error(`unexpected DOM selection highlight on stage chrome (${nonCollapsedSelectionCount})`);
  if (blueFlashFrames > 0) throw new Error(`unexpected blue background flash frames detected (${blueFlashFrames})`);
  if (!(minStageOpacity >= 0.99)) throw new Error(`stage opacity dipped to ${minStageOpacity} on click`);
  return { clickFlashClean: true };
}

export function auditAssistantNavigation({ bar, center, tabs, avatar, safeTrack, activeKey, indicator, docking }) {
  const midpoint = r => (r.left + r.right) / 2;
  const width = r => r.right - r.left;
  if (docking) {
    if (tabs.length !== 3) throw new Error(`Expected three assistant icon tabs, got ${tabs.length}`);
    for (const [index, tab] of tabs.entries()) {
      if (!tab.hit) throw new Error("obstructed assistant tab");
      if (tab.clipped || tab.left < center.left - 0.5 || tab.right > center.right + 0.5 || tab.top < center.top - 0.5 || tab.bottom > center.bottom + 0.5 ||
          !(width(tab) >= 24 && tab.bottom - tab.top >= 24)) throw new Error("clipped or undersized assistant tab");
      if (index && tabs[index - 1].right > tab.left + 0.5) throw new Error("overlap or unordered assistant tabs");
    }
    const widthSpread = Math.max(...tabs.map(width)) - Math.min(...tabs.map(width));
    const rowSpread = Math.max(...tabs.map(t => t.top)) - Math.min(...tabs.map(t => t.top));
    if (widthSpread > 1 || rowSpread > 1) throw new Error(`uneven assistant icon tabs (widthSpread=${widthSpread}px, rowSpread=${rowSpread}px)`);
    const hudCenterError = Math.abs(midpoint(center) - (midpoint(tabs[0]) + midpoint(tabs.at(-1))) / 2);
    if (!(hudCenterError < 1)) throw new Error(`asymmetric HUD: ${hudCenterError}px off its own axis`);
    const indicatorError = activeKey && indicator ? Math.max(Math.abs(midpoint(activeKey) - midpoint(indicator)),
      Math.abs(width(activeKey) - width(indicator)), Math.abs(activeKey.top - indicator.top), Math.abs(activeKey.bottom - indicator.bottom)) : 0;
    if (!!activeKey !== !!indicator || !(indicatorError < 1)) throw new Error(`misaligned assistant tab indicator: ${indicatorError}px`);
    const track = safeTrack ?? bar;
    if (avatar && (avatar.hit === false || avatar.clipped || avatar.left < track.left || avatar.right > track.right))
      throw new Error("clipped or obstructed assistant portrait");
    const avatarOffset = avatar ? Math.abs(midpoint(track) - midpoint(avatar)) : 0;
    if (avatar && !(avatarOffset <= 2)) throw new Error(`stage/avatar center offset ${avatarOffset}px exceeds 2px`);
    return { tabCount: tabs.length, widthSpread, rowSpread, avatarOffset, hudCenterError, indicatorError };
  }
  if (tabs.length !== 3) throw new Error(`Expected three assistant tabs, got ${tabs.length}`);
  const [a, b, c] = tabs;
  for (const [index, tab] of tabs.entries()) {
    if (!tab.hit) throw new Error("obstructed assistant tab");
    if (tab.clipped || tab.left < center.left || tab.right > center.right || tab.top < center.top || tab.bottom > center.bottom ||
        !(width(tab) > 0 && tab.bottom > tab.top)) throw new Error("clipped assistant tab");
    if (index && tabs[index - 1].right > tab.left) throw new Error("overlap or unordered assistant tabs");
  }
  const offset = Math.abs(midpoint(center) - midpoint(bar));
  const symmetry = Math.max(Math.abs(midpoint(b) - midpoint(bar)), Math.abs((midpoint(a) + midpoint(c)) / 2 - midpoint(bar)),
    Math.max(...tabs.map(width)) - Math.min(...tabs.map(width)), Math.abs((b.left - a.right) - (c.left - b.right)),
    Math.max(...tabs.map(t => t.top)) - Math.min(...tabs.map(t => t.top)), Math.max(...tabs.map(t => t.bottom)) - Math.min(...tabs.map(t => t.bottom)));
  if (!(Math.max(offset, symmetry) < 1)) throw new Error(`assistant center offset ${offset}px, symmetry error ${symmetry}px (both must be <1px)`);
  const avatarOffset = avatar ? Math.abs(midpoint(center) - midpoint(avatar)) : 0;
  if (avatar && !(avatarOffset <= 1.5)) throw new Error(`switcher/avatar center offset ${avatarOffset}px exceeds 1.5px`);
  return { offset, symmetry, avatarOffset };
}

function diagnostics(report, method, params) {
  if (method === "Runtime.exceptionThrown") {
    const { exception, text } = params.exceptionDetails;
    report.errors.push(`pageerror: ${exception?.description ?? text}`);
  } else if (method === "Runtime.consoleAPICalled" && ["error", "assert"].includes(params.type)) {
    report.errors.push(`console.error: ${params.args.map(a => a.description ?? a.value).join(" ")}`);
  } else if (method === "Runtime.consoleAPICalled" && params.args.some(a => /\bnot\s*found\b/i.test(a.value ?? ""))) {
    report.errors.push("console: not found");
  } else if (method === "Network.responseReceived" && params.response.status >= 400) {
    report.errors.push(`HTTP ${params.response.status} ${new URL(params.response.url).pathname}`);
  } else if (method === "Log.entryAdded" && params.entry.level === "error") {
    report.errors.push(params.entry.text);
  } else if (method === "Runtime.bindingCalled" && params.name === "qaToast") {
    const toast = JSON.parse(params.payload);
    if (!report.toasts.includes(toast.text)) report.toasts.push(toast.text);
    if (toast.error || /not\s*found|\b(?:404|500)\b|uncaught|unhandled/i.test(toast.text)) report.errors.push(`toast: ${toast.text}`);
  }
}

const byId = id => `[data-testid="${id}"]`;
const stage = byId("pure-assistant-stage");
const profile = byId("assistant-dot-companion-card");
const toggle = byId("assistant-profile-toggle");
const drawer = byId("assistant-drawer");
const close = `${drawer} [aria-label="关闭面板"]`;
const abilities = byId("assistant-abilities-space");
const abilitiesBtn = byId("assistant-abilities-btn");
const memoriesBtn = byId("assistant-memories-btn");
const chatBtn = byId("assistant-chat-btn");

async function exercise(send, url, { server, probes }, dir, report) {
  const { width, height, theme } = report;
  const ensureHealthy = () => { if (report.errors.length) throw new Error(report.errors[0]); };
  const evaluate = async expression => {
    ensureHealthy();
    const { result, exceptionDetails } = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    ensureHealthy();
    return result.value;
  };
  const visible = selector => `Array.from(document.querySelectorAll(${JSON.stringify(selector)})).some(el =>
    el.checkVisibility({opacityProperty:true,visibilityProperty:true}) && el.getBoundingClientRect().width > 0)`;
  const shown = selector => evaluate(visible(selector));
  const checkSingleModalInvariant = async label => {
    const count = await evaluate(`Array.from(document.querySelectorAll('.pk-modal,.pk-dialog,.settings-frame')).filter(el =>
      el.checkVisibility({opacityProperty:true,visibilityProperty:true}) && el.getBoundingClientRect().width > 0).length`);
    if (count > 1) {
      report.violations.push(`${label}: modal-on-modal stacking detected (visibleModalCount=${count})`);
    }
    return count;
  };
  const settle = () => evaluate(`(async () => {
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
    await document.fonts.ready;
    await frame();
    const animations = document.getAnimations().filter(a => a.effect?.getComputedTiming().iterations !== Infinity);
    await Promise.allSettled(animations.map(a => a.finished));
    await frame();
  })()`);
  // Keep independent failures in the report even when the rest of the route is still usable.
  const verify = (label, check) => {
    try { check(); } catch (error) { report.violations.push(`${label}: ${error.message}`); }
  };
  const audit = async label => {
    const data = await evaluate(`(${measure})()`);
    if (data.width !== width || data.height !== height || data.theme !== theme) throw new Error("Viewport or theme did not apply");
    const state = { label, ...data };
    report.states.push(state);
    verify(label, () => Object.assign(state, auditGeometry(data)));
    verify(label, () => Object.assign(state, auditAssistantNavigation(data)));
    if (await evaluate(`/\\bnot\\s*found\\b/i.test(document.body.innerText)`)) report.violations.push(`${label}: visible not found`);
  };
  const escape = async () => {
    for (const type of ["keyDown", "keyUp"]) await send("Input.dispatchKeyEvent", { type, key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await settle();
  };
  const click = async (label, selector, expected, { motion, panel, overlay, title, workbench } = {}) => {
    const point = await until(`${label} button ${selector}`, () => evaluate(`(${measure})(${JSON.stringify(selector)})`));
    if (!point.hit || point.clipped || point.left < 0 || point.top < 0 || point.right > width || point.bottom > height)
      throw new Error(`Cannot click ${label}: ${JSON.stringify(point)}`);
    if (await evaluate(expected)) throw new Error(`${label} postcondition was already true`);
    if (title && !point.text.includes(title)) report.violations.push(`${label}: expected label ${title}, got ${point.text}`);
    const { x, y } = point;
    const entry = { label, selector, x, y };
    if (motion || panel) await evaluate(`(${observeInteraction})(${JSON.stringify(motion ?? null)})`);
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    for (const type of ["mousePressed", "mouseReleased"]) {
      await send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
    }
    report.clicks.push(entry);
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 0, y: 0 });
    const modal = ".pk-modal,.pk-dialog";
    await until(`${label} state change`, () => evaluate(panel ? `(${expected}) || ${visible(modal)}` : expected));
    await settle();
    entry.changed = await evaluate(expected);
    if (motion || panel) Object.assign(entry, await evaluate("window.finishQaProbe()"));
    if (motion) {
      verify(label, () => auditMotion(entry.motion, motion === profile || motion === drawer || overlay === true));
      const el = await evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(motion)});
        const rect = el?.getBoundingClientRect();
        return { phase: el?.closest('[data-motion]')?.dataset.motion, rect: rect?.toJSON() };
      })()`);
      entry.surface = el;
      if (el.phase !== "open") report.violations.push(`${label}: missing open motion state`);
      if (motion === profile && !(el.rect && el.rect.left + el.rect.right > width && el.rect.right <= width))
        report.violations.push(`${label}: profile outside right panel`);
    }
    if (panel) {
      Object.assign(entry, await evaluate(`(() => {
        const drawers = document.querySelectorAll('${drawer}');
        const shell = drawers[0];
        const content = shell?.querySelector(${JSON.stringify(panel)});
        const r = shell?.getBoundingClientRect();
        return { inside: drawers.length === 1 && Boolean(content?.checkVisibility({opacityProperty:true,visibilityProperty:true})),
          rightAligned: Boolean(r && r.left + r.right > innerWidth && r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight),
          bounds: r?.toJSON(), space: shell?.dataset.space, motionState: shell?.dataset.motion };
      })()`));
      verify(label, () => auditDrawer(entry));
      if (entry.modalCount) {
        await shot(`${label}-unexpected-modal`);
        await escape();
        return false;
      }
    }
    if (!entry.changed) throw new Error(`${label} state reverted`);
    await checkSingleModalInvariant(label);
    // Intentional overlays cover the header. Re-test header hit targets on dismissal.
    if (!overlay && !workbench) await audit(label);
    return true;
  };
  const shot = async (name, reportAlias) => {
    if (name !== "failure") {
      await until("notifications to clear", () => evaluate(`!document.querySelector('.toast-item')`));
      await settle();
    }
    const filename = `${width}x${height}-${theme}-${name}.png`;
    const { data } = await send("Page.captureScreenshot", { format: "png", fromSurface: true });
    const png = Buffer.from(data, "base64");
    if (png.readUInt32BE(16) !== width || png.readUInt32BE(20) !== height) throw new Error(`Wrong screenshot size: ${filename}`);
    const sha256 = createHash("sha256").update(png).digest("hex");
    // Keep the original evidence names and explicitly identify identical copies used by the HTML builder.
    for (const id of reportAlias ? [name, reportAlias] : [name]) {
      const file = `${width}x${height}-${theme}-${id}.png`;
      writeFileSync(join(dir, file), png);
      report.screenshots.push(file);
      report.artifacts.push({ filename: file, name: id, width, height, theme, bytes: png.length, sha256,
        ...(id === name ? {} : { aliasOf: filename }) });
    }
  };
  const workbench = async () => {
    const work = { workbench: true };
    const bar = ".v3-tabs-right";
    const row = '.v3-sidebar .v3-agent[data-agent-key="dev-mac/hc:t5"]';
    const expand = '.v3-sidebar button[aria-label="展开侧栏"]';
    if (await shown(expand)) await click("expand sidebar", expand, visible(".v3-sidebar .v3-agent-title"), work);
    const sidebarAgent = '.v3-sidebar .v3-agent:not([data-agent-key="dev-mac/hc:t5"])';
    const workEntry = (await shown(sidebarAgent)) ? sidebarAgent : byId("sidebar-tasks-entry");
    await click("return to work", workEntry, `!${visible(stage)} && ${visible(bar)}`, work);
    await shot("workbench", "work");
    const point = await evaluate(`(${measure})(${JSON.stringify(row)})`);
    const modal = '.pk-modal,.pk-dialog,[role="dialog"],[aria-modal="true"],.srec-modal';
    await evaluate(`(${observeInteraction})(null, ${JSON.stringify(modal)})`);
    const first = await evaluate(`(${observeDormant})(${JSON.stringify(row)})`);
    report.workbench = { states: [first] };
    try {
      if (!first.header || first.recovery || first.strip) report.violations.push("workbench: manual recovery UI or missing action bar");
      if (!point || first.dormant !== "true") throw new Error("Missing native dormant demo row before activation");
      await shot("dormant-before");
      if (probes.length !== 1) throw new Error(`Expected one demo RPC dispatcher, found ${probes.length}`);
      const { name, lineNumber, columnNumber } = probes[0];
      await withWakeObserver(send, { url: new URL(name, url).href, lineNumber, columnNumber }, async () => {
        await click("open dormant chat", row, `window.qaWake.snapshot().selected`, work);
        await until("automatic session.wake", () => evaluate(`(() => {
          const s = window.qaWake.snapshot();
          return s.dormant === "false" && !s.waking;
        })()`));
        await shot("dormant-after");
      });
    } finally {
      report.workbench = await evaluate("window.qaWake.finish()");
    }
    auditDormant(report.workbench);
    if (await evaluate(`/\\bnot\\s*found\\b/i.test(document.body.innerText)`)) throw new Error("workbench: visible not found");
    // Keep dormant-after untouched. Only after the wake verdict, tuck an unrelated demo
    // handoff preview via its own button to provide a separate, unobstructed reading view.
    const preview = byId("ai-browser-floating-pip");
    const tuckAll = byId("aib-pip-tuck-all-btn");
    if (await shown(preview)) {
      await click("tuck demo preview", await shown(tuckAll) ? tuckAll : byId("aib-pip-tuck-btn"), `!${visible(preview)}`, work);
      report.workbench.previewTucked = true;
    }
    const reading = await evaluate("window.qaWake.snapshot()");
    if (!reading.selected || reading.dormant !== "false" || !reading.history || !reading.editable)
      throw new Error("chat history or input lost after wake");
    await shot("dormant-woken");
  };
  await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  await send("Emulation.setFocusEmulationEnabled", { enabled: true });
  await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: theme }] });
  const { identifier } = await send("Page.addScriptToEvaluateOnNewDocument", { source: `(${bootstrap})('${server}', '${theme}')` });
  try {
    await send("Page.navigate", { url });
    await until("demo document committed", () => evaluate(`location.href === ${JSON.stringify(url)}`));
    const entry = byId("mode-switch-assistant");
    await until("desktop demo", () => shown(entry));
    await settle();
    if (await shown(stage)) throw new Error("Expected a fresh demo work page before entering the assistant");
    await click("chat", entry, visible(`${stage} .asst-composer-wrap`));
    const flashProbe = await evaluate(`(() => {
      const st = document.querySelector('[data-testid="pure-assistant-stage"]');
      if (!st) throw new Error("Missing pure-assistant-stage");
      const stageUserSelect = getComputedStyle(st).userSelect || getComputedStyle(st).webkitUserSelect || "auto";
      const isBlueDominant = (colorStr) => {
        if (!colorStr || colorStr === "transparent") return false;
        const rgb = colorStr.match(/rgba?\\((\\d+(?:\\.\\d+)?),\\s*(\\d+(?:\\.\\d+)?),\\s*(\\d+(?:\\.\\d+)?)(?:,\\s*([\\d.]+))?\\)/);
        if (rgb) {
          const a = rgb[4] === undefined ? 1 : Number(rgb[4]);
          if (a <= 0.02) return false;
          return Number(rgb[3]) - Math.max(Number(rgb[1]), Number(rgb[2])) >= 12;
        }
        const srgb = colorStr.match(/color\\(srgb\\s+([\\d.]+)\\s+([\\d.]+)\\s+([\\d.]+)(?:\\s*\\/\\s*([\\d.]+))?\\)/);
        if (srgb) {
          const a = srgb[4] === undefined ? 1 : Number(srgb[4]);
          if (a <= 0.02) return false;
          return (Number(srgb[3]) - Math.max(Number(srgb[1]), Number(srgb[2]))) * 255 >= 12;
        }
        return false;
      };
      const state = {
        dropVeilFlashed: false,
        nonCollapsedSelectionCount: 0,
        blueFlashFrames: 0,
        minStageOpacity: 1,
        avatarFramingMismatch: false,
      };
      const sample = () => {
        if (document.querySelector(".asst-drop-veil")) state.dropVeilFlashed = true;
        const sel = window.getSelection();
        if (sel && sel.rangeCount > 0 && !sel.isCollapsed && sel.toString().trim().length > 0) {
          state.nonCollapsedSelectionCount += 1;
        }
        const cs = getComputedStyle(st);
        state.minStageOpacity = Math.min(state.minStageOpacity, Number(cs.opacity || "1"));
        const targets = [
          st,
          document.querySelector('[data-testid="mode-switch-assistant"]'),
          document.querySelector(".v3-primary-mascot"),
          document.querySelector(".asst-bighead-frame"),
          document.querySelector('[data-testid="assistant-stage-profile"]'),
        ].filter(Boolean);
        for (const el of targets) {
          const ecs = getComputedStyle(el);
          if (isBlueDominant(ecs.backgroundColor)) state.blueFlashFrames += 1;
          if (ecs.outlineStyle !== "none" && isBlueDominant(ecs.outlineColor)) state.blueFlashFrames += 1;
        }
        const img = document.querySelector(".asst-bighead-img");
        const vid = document.querySelector(".asst-bighead-video");
        if (img && vid && getComputedStyle(img).objectPosition !== getComputedStyle(vid).objectPosition) {
          state.avatarFramingMismatch = true;
        }
      };
      sample();
      const obs = new MutationObserver(sample);
      obs.observe(st, { attributes: true, childList: true, subtree: true });
      document.addEventListener("selectionchange", sample);
      window.__qaFlashProbe = {
        sample,
        finish() {
          sample();
          obs.disconnect();
          document.removeEventListener("selectionchange", sample);
          delete window.__qaFlashProbe;
          return state;
        },
      };
      const r = st.getBoundingClientRect();
      return { stageUserSelect, gx: Math.round(r.left + 44), gy: Math.round(r.top + 140) };
    })()`);
    // 1) Single click, micro-jitter drag click, and double-click on stage gutter
    for (const [x1, y1, x2, y2, cnt] of [
      [flashProbe.gx, flashProbe.gy, flashProbe.gx, flashProbe.gy, 1],
      [flashProbe.gx, flashProbe.gy, flashProbe.gx + 14, flashProbe.gy + 12, 1],
      [flashProbe.gx + 10, flashProbe.gy + 10, flashProbe.gx + 10, flashProbe.gy + 10, 2],
    ]) {
      await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: x1, y: y1 });
      await send("Input.dispatchMouseEvent", { type: "mousePressed", x: x1, y: y1, button: "left", clickCount: cnt });
      if (x2 !== x1 || y2 !== y1) await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: x2, y: y2, buttons: 1 });
      await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: x2, y: y2, button: "left", clickCount: cnt });
    }
    // 2) Simulate intra-window image/URI drag + focus recovery from data-user-idle/data-app-focused=false
    const flashSummary = await evaluate(`(() => {
      const st = document.querySelector('[data-testid="pure-assistant-stage"]');
      const pane = document.querySelector(".assistant-pane-root");
      const welcome = document.querySelector(".asst-dot-welcome");
      if (pane) {
        window.dispatchEvent(new DragEvent("dragstart", { bubbles: true }));
        const dt = new DataTransfer();
        dt.setData("text/uri-list", location.origin + "/favicon.ico");
        pane.dispatchEvent(new DragEvent("dragenter", { bubbles: true, cancelable: true, dataTransfer: dt }));
        window.__qaFlashProbe?.sample();
        pane.dispatchEvent(new DragEvent("dragleave", { bubbles: true, cancelable: true, dataTransfer: dt }));
        window.dispatchEvent(new DragEvent("dragend", { bubbles: true }));
      }
      document.documentElement.setAttribute("data-user-idle", "");
      document.documentElement.dataset.appFocused = "false";
      document.documentElement.removeAttribute("data-user-idle");
      document.documentElement.dataset.appFocused = "true";
      const probeState = window.__qaFlashProbe?.finish() ?? {
        dropVeilFlashed: Boolean(document.querySelector(".asst-drop-veil")),
        nonCollapsedSelectionCount: 0,
        blueFlashFrames: 0,
        minStageOpacity: 1,
        avatarFramingMismatch: false,
      };
      const minStageOpacity = Math.min(
        probeState.minStageOpacity,
        Number(getComputedStyle(st).opacity || "1"),
        welcome ? Number(getComputedStyle(welcome).opacity || "1") : 1,
      );
      const cs = getComputedStyle(st);
      if (probeState.avatarFramingMismatch) {
        throw new Error("Assistant avatar img and video object-position mismatch causes crossfade jump");
      }
      return {
        stageUserSelect: cs.userSelect || cs.webkitUserSelect || "auto",
        dropVeilFlashed: probeState.dropVeilFlashed,
        nonCollapsedSelectionCount: probeState.nonCollapsedSelectionCount,
        blueFlashFrames: probeState.blueFlashFrames,
        minStageOpacity,
      };
    })()`);
    report.clickFlash = flashSummary;
    verify("stage-click-flash", () => auditAssistantStageClickFlash(flashSummary));
    await shot("chat", "assistant");
    // Verify the left switcher accessible labels (对话 / 备忘录 / 能力) and zero retired copy or ugly sidebar sleeping block
    const navCheck = await evaluate(`(() => {
      const labels = Array.from(document.querySelectorAll('.v3-asst-switcher button'), b => (b.getAttribute('aria-label') || b.textContent || '').trim());
      const hasUglySleeping = Boolean(document.querySelector('[data-testid="sidebar-sleeping-sessions"]'));
      const removedClutter = ['mode-switch-work', 'assistant-sources-open-btn', 'tea-dock-pill'].filter(id => Boolean(document.querySelector('[data-testid="' + id + '"]')));
      const text = document.body.innerText || '';
      const banned = ['\u8fde\u63a5\u5668', '\u5b9a\u65f6\u4e0e\u8fde\u63a5', '\u5de5\u5177\u7bb1', '\u914d\u7f6e'].filter(w => text.includes(w));
      return { labels, hasUglySleeping, removedClutter, banned };
    })()`);
    if (navCheck.labels.join("/") !== "对话/备忘录/能力") throw new Error(`Unexpected switcher icon tabs: ${navCheck.labels.join("/")}`);
    if (navCheck.hasUglySleeping) throw new Error("Removed sidebar-sleeping-sessions reappeared");
    if (navCheck.removedClutter.length) throw new Error(`Removed topbar clutter reappeared: ${navCheck.removedClutter.join(", ")}`);
    if (navCheck.banned.length) throw new Error(`Retired UI wording visible: ${navCheck.banned.join(", ")}`);

    const back = `!${visible(drawer)} && ${visible(`${stage} .asst-composer-wrap`)}`;
    const openPanel = (label, selector, panel, title, motion = drawer) =>
      click(label, selector, visible(panel), { panel, title, motion });
    const closePanel = async label => {
      if (await shown(drawer)) await click(`close ${label}`, close, back);
    };
    if (await shown(profile)) await click("hide profile", toggle, `!${visible(profile)}`);
    await click("show profile", toggle, visible(profile), { motion: profile });
    await shot("profile");
    const toolsToggle = `${profile} ${byId("dot-utility-toggle")}`;
    const toolsKey = `${profile} ${byId("dot-edit-profile-btn")}`;
    const openProfileTools = async label => {
      if (!await shown(toolsKey)) await click(label, toolsToggle, visible(toolsKey));
    };
    if (await shown(toolsKey)) throw new Error("Profile tools must not crowd the team on first open");
    await openProfileTools("open profile tools");
    await shot("profile-tools");
    await click("collapse profile tools", toolsToggle, `!${visible(toolsKey)}`);
    await openProfileTools("reopen profile tools");
    const edit = `${profile} ${byId("dot-edit-profile-btn")}`;
    const editor = `${profile} ${byId("dot-profile-editor")}`;
    const picker = byId("assistant-avatar-picker-modal");
    const sheet = `${picker} .asst-avatar-picker-sheet`;
    const reel = byId("assistant-avatar-reel");
    // The profile editor opens its picker on entry. Exercise that user action before the in-editor trigger.
    await click("edit profile", edit,
      `${visible(editor)} && ${visible(reel)} && ${visible(sheet + '[data-motion="open"]')}`, { overlay: true });
    await click("close initial avatar picker", `${picker} [aria-label="关闭头像选择"]`, `!${visible(reel)}`);
    await click("avatar", `${editor} ${byId("assistant-avatar-trigger")}`, visible(reel), { overlay: true, motion: sheet });
    report.avatar = await evaluate(`(() => {
      const el = document.querySelector('${sheet}');
      const r = el?.getBoundingClientRect();
      return { centered: Boolean(r && Math.abs(r.left + r.right - innerWidth) / 2 < 1 && Math.abs(r.top + r.bottom - innerHeight) / 2 < 1),
        picker: ${visible(picker)}, reel: ${visible(`${picker} ${reel}.is-square-tiles`)},
        upload: ${visible(`${picker} ${byId("assistant-avatar-upload-btn")}`)}, nickname: ${visible(`${picker} ${byId("assistant-custom-name-input")}`)} };
    })()`);
    if (Object.values(report.avatar).includes(false)) report.violations.push(`avatar: missing or off-center selector ${JSON.stringify(report.avatar)}`);
    await shot("avatar");
    const dismissPicker = `${picker} [aria-label="关闭头像选择"]`;
    if (await shown(dismissPicker)) await click("close avatar", dismissPicker, `!${visible(reel)}`);
    else {
      await escape();
      if (await shown(reel)) throw new Error("Avatar picker did not close on Escape");
      await audit("close avatar");
    }
    await click("close profile editor", byId("dot-edit-profile-done-btn"), `!${visible(editor)}`);
    const subscriptions = byId("assistant-sources-panel");
    const ear = byId("assistant-phone-ear");
    const phoneDock = byId("assistant-phone-dock");
    const phoneModal = ".ap-modal-sheet";
    const phoneClosed = `!${visible(phoneDock)} && !${visible(phoneModal)}`;
    const memories = byId("assistant-inline-memories-space");
    const memoriesActive = visible(`${memoriesBtn}[aria-pressed="true"]`);
    const drawerBack = `${drawer} ${byId("assistant-drawer-back-btn")}`;
    const checkMemories = async (label, trigger, fromCard) => {
      await click(label, trigger, `${visible(memories)} && ${memoriesActive} && (${phoneClosed})`, { panel: memories, motion: drawer });
      await shot(label);
      const target = fromCard ? visible(profile) : `!${visible(profile)} && ${visible(`${stage} .asst-composer-wrap`)}`;
      await click(`return from ${label}`, `${drawerBack}[aria-label="${fromCard ? "返回资料卡" : "返回对话"}"]`,
        `!${visible(drawer)} && ${target} && !${memoriesActive} && (${phoneClosed})`);
    };
    const sourceHub = byId("phone-source-hub");
    const phoneSubscriptions = `${sourceHub} ${byId("assistant-phone-subscriptions")}`;
    const messagesTab = byId("assistant-phone-tab-messages");
    const sourcesTab = byId("assistant-phone-tab-sources");
    const activeTab = tab => visible(`${tab}[aria-current="page"]`);
    const allFilter = byId("phone-filter-all");
    const updatesFilter = byId("phone-filter-updates");
    const selectedFilter = filter => `${filter}[aria-pressed="true"]`;
    const studio = byId("phone-dressup-studio");
    const openPhonePage = async (label, trigger, page, condition = "true") => {
      // Only a narrow, intentional phone modal can cover the HUD. Docked states retain the full audit.
      await click(label, trigger, `${visible(page)} && (${condition})`, { overlay: true });
      const docked = await shown(phoneDock), modal = await shown(phoneModal);
      if (docked === modal || !await shown(`${docked ? phoneDock : phoneModal} ${page}`))
        throw new Error(`${label}: expected page inside exactly one phone`);
      if (docked) await audit(label);
      await shot(label);
    };
    if (!await shown(profile)) await click("open profile for memories", toggle, visible(profile), { motion: profile });
    await openProfileTools("show tools for memories");
    await checkMemories("profile-memories", `${profile} ${byId("dot-quick-memories")}`, true);
    await click("hide profile after memories", toggle, `!${visible(profile)} && ${visible(ear)}`);

    // Start from the rail before using the subscription shortcut, which can restore Sources.
    await openPhonePage("phone-inbox", ear, selectedFilter(allFilter), activeTab(messagesTab));
    await openPhonePage("phone-updates", updatesFilter, selectedFilter(updatesFilter),
      `${activeTab(messagesTab)} && !${visible(selectedFilter(allFilter))}`);
    await openPhonePage("phone-all", allFilter, selectedFilter(allFilter),
      `${activeTab(messagesTab)} && !${visible(selectedFilter(updatesFilter))}`);
    await openPhonePage("phone-sources", sourcesTab, sourceHub, activeTab(sourcesTab));
    await openPhonePage("phone-dress", byId("assistant-phone-skin-btn"), studio, `!${visible(sourceHub)}`);
    await openPhonePage("phone-cancel-dress", byId("dressup-cancel-btn"), sourceHub,
      `${activeTab(sourcesTab)} && !${visible(studio)}`);
    await openPhonePage("phone-messages", messagesTab, selectedFilter(allFilter),
      `${activeTab(messagesTab)} && !${visible(sourceHub)}`);
    await click("collapse messages", byId("assistant-phone-collapse-btn"), `(${phoneClosed}) && ${visible(ear)}`);

    await click("open profile for subscriptions", toggle, visible(profile), { motion: profile });
    await openProfileTools("show tools for subscriptions");
    await openPhonePage("phone-subscriptions", `${profile} ${byId("dot-subscriptions-btn")}`, phoneSubscriptions, activeTab(sourcesTab));
    // The phone remains self-contained. The creation forms are checked in the phone below.
    if (await evaluate(`document.querySelector('${sourceHub} .phone-source-heading button, ${sourceHub} a') !== null`))
      throw new Error("Phone sources must not launch desktop management or a link");
    await click("return from phone subscriptions", byId("phone-command-back"), `(${phoneClosed}) && ${visible(ear)}`);
    if (await shown(profile)) await click("hide profile again", toggle, `!${visible(profile)}`);
    if (!await shown(ear)) throw new Error("Missing collapsed assistant phone rail");
    await checkMemories("memories", memoriesBtn, false);
    await openPanel("reopen memories", memoriesBtn, memories);
    await openPanel("abilities", abilitiesBtn, abilities, undefined, `${drawer} .v3-dot-drawer-stage`);
    const presets = await evaluate(`Array.from(document.querySelectorAll('${abilities} [data-preset]'), r => r.dataset.preset)`);
    if (!presets.length || new Set(presets).size !== presets.length) throw new Error("Missing or duplicate presets");
    const preset = id => `${abilities} [data-preset=${JSON.stringify(id)}] [role="switch"]`;
    const enabled = id => visible(`${preset(id)}[aria-checked="true"]`);
    const disabled = id => visible(`${preset(id)}[aria-checked="false"]`);
    for (const id of presets) {
      if (!await evaluate(disabled(id))) throw new Error(`Expected an unused demo preset: ${id}`);
      await click(`enable ${id}`, preset(id), enabled(id));
    }
    await shot("abilities");
    for (const [label, shortcut, add, panel, form] of [
      ["subscriptions", "assistant-space-tab-subscriptions", "phone-add-subscription", subscriptions, "assistant-add-source-inline"],
      ["social", "assistant-space-tab-connectors", "phone-add-connection", byId("assistant-connector-space"), "social-account-inline-form"],
    ]) {
      await openPhonePage(label, `${abilities} ${byId(shortcut)}`, sourceHub, activeTab(sourcesTab));
      await openPhonePage(`setup-${label}`, byId(add), panel);
      if (label === "social") {
        await openPhonePage("manual-connection", byId("social-account-add-btn"), byId(form));
      }
      if (!await shown(`${byId("phone-source-setup")} ${panel} ${byId(form)}`))
        throw new Error(`${label} form escaped its phone`);
      if (await evaluate(`!!document.querySelector('.phone-source-editor a[href],.v3-dot-drawer [data-testid="${form}"],.pk-dialog:not(.ap-modal-sheet)')`))
        throw new Error(`${label} spawned a link, external form or dialog`);
      await shot(`add-${label}`);
      await openPhonePage(`back-${label}`, byId("phone-source-setup-back"), sourceHub, `!${visible(panel)}`);
      await click(`return from ${label}`, byId("phone-command-back"), `(${phoneClosed}) && ${visible(abilities)}`);
    }
    if (await openPanel("tools", byId("assistant-tools-open-btn"), byId("assistant-tools-panel"), "办事工具",
      `${drawer} .v3-dot-drawer-stage`)) await shot("tools");
    await closePanel("tools");
    await closePanel("abilities");
    await openPanel("settings", byId("assistant-inline-config-btn"), byId("assistant-inline-config-space"));
    await shot("settings", "config");
    const inspectSettings = async (container, guide) => {
      const data = await evaluate(`(() => {
      const el = document.querySelector('${container}');
      const visible = node => node.checkVisibility({visibilityProperty:true,opacityProperty:true}) && node.getClientRects().length;
      const links = [...el.querySelectorAll('${guide}')].filter(visible);
      return { guide: links.length === 1 && links[0].innerText.trim() === '快速引导',
        rows: [...el.querySelectorAll('.pv-harness-session-row,[data-testid="assistant-harness-driver-panel"]')].filter(visible).length,
        legacy: /用已有会话回复|绑定在线会话/.test(el.innerText) };
    })()`);
      if (!data.guide || data.rows || data.legacy) report.violations.push(`settings ${container}: ${JSON.stringify(data)}`);
      return data;
    };
    const guide = byId("assistant-config-guide-btn");
    report.settings = await inspectSettings(drawer, guide);
    if (report.settings.guide) {
      await click("quick-guide", guide, visible(byId("assistant-inline-onboarding")), { panel: byId("assistant-inline-onboarding") });
      await shot("quick-guide");
    }
    await closePanel("settings");
    await openPanel("reopen abilities", abilitiesBtn, abilities);
    for (const id of presets) {
      if (!await evaluate(enabled(id))) throw new Error(`Preset did not persist: ${id}`);
      await click(`disable ${id}`, preset(id), disabled(id));
    }
    await click("close after disabling", close, back);
    await click("verify disabled presets", abilitiesBtn, visible(abilities));
    for (const id of presets) {
      if (!await evaluate(disabled(id))) throw new Error(`Disabled preset returned: ${id}`);
    }
    await click("back to chat", chatBtn, back);
    // The standalone settings window opens on the models pane, unlike the in-chat reply preferences.
    const frame = ".settings-frame";
    const overlay = { overlay: true };
    const settingsGuide = byId("settings-assistant-guide-btn");
    await click("open settings window", '[data-tour="sidebar-settings"]', visible(frame), overlay);
    await click("assistant settings", `${frame} [data-section="assistant"]`, visible(`${frame} .assistant-tabs`), overlay);
    report.standaloneSettings = await inspectSettings(frame, settingsGuide);
    await shot("settings-window");
    if (report.standaloneSettings.guide) {
      await click("settings window guide", settingsGuide, visible(`${frame} ${byId("assistant-inline-onboarding")}`), overlay);
      await shot("settings-window-guide");
    }
    // Verify 扩展市场 -> 行动链快决策 inline drill-down & 订阅与额度 (ZERO modal-on-modal!)
    await click("settings plugins", `${frame} [data-section="plugins"]`, visible(`${frame} .ext-mkt`), overlay);
    await click("settings plugins tab", `${frame} .ext-mkt-tabs button[role="tab"]:nth-child(4)`, visible(`${frame} .ext-mkt-tabs button[role="tab"]:nth-child(4)[aria-selected="true"]`), overlay);
    // Fresh demo profiles can start with the built-in pack uninstalled. Install through the
    // UI and return from its automatic detail view before testing the management action.
    const installChain = `${frame} ${byId("action-chain-card-install-btn")}`;
    if (await shown(installChain)) {
      await click("install demo action-chain", installChain, visible(`${frame} ${byId("ext-detail-action-chain")}`), overlay);
      await click("return to installed action-chain", `${frame} ${byId("ext-detail-back-btn")}`, visible(`${frame} ${byId("action-chain-card-config-btn")}`), overlay);
    }
    await click("action-chain inline config", `${frame} ${byId("action-chain-card-config-btn")}`, visible(`${frame} ${byId("ext-detail-action-chain")}`), overlay);
    await click("action-chain back", `${frame} ${byId("ext-detail-back-btn")}`, visible(`${frame} ${byId("ext-plugin-card-action-chain")}`), overlay);
    await click("settings quotas", `${frame} [data-section="quotas"]`, visible(`${frame} ${byId("quotas-pane")}`), overlay);
    const quotasClean = await evaluate(`({
      alertStack: Boolean(document.querySelector('[data-testid="quotas-alert-stack"]')),
      headerSub: Boolean(document.querySelector('.settings-frame .sf-main-head-sub')),
    })`);
    if (quotasClean.alertStack) report.violations.push("settings quotas: removed quotas-alert-stack reappeared");
    if (quotasClean.headerSub) report.violations.push("settings quotas: noisy sf-main-head-sub reappeared");
    await click("close settings window", `${frame} [aria-label="关闭设置"]`, `!${visible(frame)}`);
    await workbench();
    ensureHealthy();
  } catch (e) {
    if (!report.errors.includes(e.message)) report.errors.push(e.message);
    await shot("failure").catch(() => {});
  } finally {
    await send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
    await send("Page.navigate", { url: "about:blank" });
    await until("blank document", () => evaluate('location.href === "about:blank"')).catch(() => {});
  }
}

// Both release gates use an empty, disposable profile. Report rendering never starts the demo server.
export async function withQaBrowser(chrome, run, onEvent = () => {}) {
  const executable = browserPath(chrome || process.env.CHROME_PATH || process.env.CHROME_BIN);
  const tmp = join(REPO_ROOT, "dist");
  mkdirSync(tmp, { recursive: true });
  const profileDir = mkdtempSync(join(tmp, "ui-browser-"));
  let browser, client;
  const stop = () => browser?.kill("SIGTERM");
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    const linuxCiSandboxFlags = process.platform === "linux" && process.env.CI ? ["--no-sandbox", "--disable-gpu"] : [];
    browser = spawn(executable, ["--headless=new", ...linuxCiSandboxFlags, "--mute-audio", `--user-data-dir=${profileDir}`, `--remote-debugging-address=${LOOPBACK}`,
      "--remote-debugging-port=0", "--no-first-run", "--no-default-browser-check", "--disable-background-networking",
      "--disable-component-update", "--disable-sync", "--disable-extensions", "--disable-dev-shm-usage", "about:blank"], { stdio: "ignore" });
    client = await connect(browser, profileDir, onEvent);
    return await run(client.send);
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    client?.close();
    if (browser?.pid && browser.exitCode === null && !browser.signalCode) {
      const exit = new Promise(ok => browser.once("exit", ok));
      stop();
      const timer = setTimeout(() => browser.kill("SIGKILL"), STEP_TIMEOUT_MS);
      await exit;
      clearTimeout(timer);
    }
    rmSync(profileDir, { recursive: true, force: true, maxRetries: 3 });
  }
}

async function main() {
  const { values } = parseArgs({ args: normalizeCliArgs(), options: {
    "screenshots-dir": { type: "string" }, "dist-dir": { type: "string" }, chrome: { type: "string" }, help: { type: "boolean" },
  } });
  if (values.help) return console.log("ui-qa-clickthrough.mjs [--screenshots-dir PATH] [--dist-dir PATH] [--chrome PATH]\nRuns assistant and workbench auto-wake checks in all six demo scenarios. Writes PNG files, screenshots.json and results.json.");
  const dist = resolve(values["dist-dir"] ?? join(REPO_ROOT, "apps/desktop/dist"));
  const demo = demoEndpoint(dist);
  const { server } = demo;
  const dir = resolve(values["screenshots-dir"] ?? join(REPO_ROOT, "dist/ui-qa"));
  mkdirSync(dir, { recursive: true });
  const reports = [];
  const http = await serve(dist);
  let current;
  try {
    const url = `http://${LOOPBACK}:${http.address().port}/`;
    await withQaBrowser(values.chrome, async send => {
      for (const domain of ["Page", "Runtime", "Network", "Log"]) await send(`${domain}.enable`);
      await send("Runtime.addBinding", { name: "qaToast" });
      const { product } = await send("Browser.getVersion");
      console.log(`[ui] ${product} demo://pocket -> ${server} | ${dir}`);
      for (const [width, height] of viewports) for (const theme of themes) {
        current = { width, height, theme, clicks: [], states: [], toasts: [], screenshots: [], artifacts: [], errors: [], violations: [] };
        reports.push(current);
        await exercise(send, url, demo, dir, current);
        current.errors.push(...current.violations);
        const label = `${width}x${height} ${theme}`;
        if (current.errors.length) console.error(`[ui] FAIL ${label} ${current.errors.join(" | ")}`);
        else {
          const maxError = Math.max(...current.states.map(v => v.docking
            ? Math.max(v.offset, v.hudCenterError, v.indicatorError, v.avatarOffset) : v.offset));
          console.log(`[ui] PASS ${label} ${current.clicks.length} clicks, ${current.states.reduce((s, v) => s + v.pairs, 0)} pairs, max alignment error ${maxError}px`);
        }
        const complete = reports.length === viewports.length * themes.length;
        const passed = complete && reports.every(r => !r.errors.length);
        const screenshots = reports.flatMap(r => r.artifacts);
        writeFileSync(join(dir, "screenshots.json"), JSON.stringify(screenshots, null, 2));
        writeFileSync(join(dir, "results.json"), JSON.stringify({ product, server, complete, passed, screenshots, reports }, null, 2));
      }
      const failures = reports.filter(r => r.errors.length);
      if (failures.length) throw new Error(`${failures.length}/${reports.length} scenarios failed. See ${join(dir, "results.json")}`);
    }, (method, params) => { if (current) diagnostics(current, method, params); });
  } finally {
    http.closeAllConnections();
    http.close();
  }
}

if (isDirectRun(import.meta.url)) main().catch(error => { console.error(`[ui] FAIL ${error.message}`); process.exitCode = 1; });
