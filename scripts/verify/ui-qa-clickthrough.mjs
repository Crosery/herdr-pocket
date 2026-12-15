#!/usr/bin/env node
/** Run against the unmodified desktop build, with an isolated browser profile and loopback origin. */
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
const STEP_TIMEOUT_MS = 12_000; // Bound browser startup, CDP responses and DOM readiness independently.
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
  const bundles = scripts.map(([, name]) => readFileSync(join(dist, name), "utf8"));
  const server = ["demo://pocket", "demo://local"].find(url => bundles.some(js => js.includes(url)));
  if (!server) throw new Error("No supported demo session in desktop build. Refusing a live connection.");
  return server;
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

async function until(label, probe) {
  const end = performance.now() + STEP_TIMEOUT_MS;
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
  });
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
    return { name, left, right, top, bottom, x, y, clipped, hit: el.contains(target), coveredBy: target?.classList.value };
  };
  if (selector) {
    const el = [...document.querySelectorAll(selector)].find(visible);
    if (!el || el.matches(':disabled,[aria-disabled="true"]')) return null;
    el.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
    return rect(el);
  }
  const bars = [...document.querySelectorAll(".v3-asst-topbar")].filter(visible);
  if (bars.length !== 1) throw new Error(`Expected one visible assistant topbar, found ${bars.length}`);
  const bar = bars[0];
  const center = bar.querySelector(".v3-asst-switcher") ?? bar.querySelector('[data-testid="assistant-profile-toggle"]');
  if (!center || !visible(center)) throw new Error("Missing center control");
  const controls = 'button,a[href],input,select,[role="button"],[role="tab"],[role="switch"],[role="menuitem"],[tabindex="0"]';
  const items = [...bar.querySelectorAll(controls)].filter(el => {
    const ancestor = el.parentElement.closest(controls);
    return visible(el) && (!ancestor || !bar.contains(ancestor));
  }).map(rect);
  return { bar: rect(bar), center: rect(center), items, width: innerWidth, height: innerHeight, theme: document.documentElement.dataset.theme };
}

export function auditGeometry({ width, height, bar, center, items }) {
  const inside = r => r.left >= 0 && r.right <= width && r.top >= 0 && r.bottom <= height &&
    r.left < r.right && r.top < r.bottom && !r.clipped;
  if (!inside(bar) || !inside(center) || center.left < bar.left || center.right > bar.right) throw new Error(`clipped bar or center: ${JSON.stringify({ bar, center })}`);
  const offset = Math.abs(center.left + center.right - bar.left - bar.right) / 2;
  if (offset > CENTER_LIMIT_PX) throw new Error(`center offset ${offset}px exceeds ${CENTER_LIMIT_PX}px`);
  if (!items.some(r => r.right <= center.left) || !items.some(r => r.left >= center.right)) throw new Error("Missing topbar side controls");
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

function diagnostics(report, method, params) {
  if (method === "Runtime.exceptionThrown") {
    const { exception, text } = params.exceptionDetails;
    report.errors.push(`pageerror: ${exception?.description ?? text}`);
  } else if (method === "Runtime.consoleAPICalled" && ["error", "assert"].includes(params.type)) {
    report.errors.push(`console.error: ${params.args.map(a => a.description ?? a.value).join(" ")}`);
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

async function exercise(send, url, server, dir, report) {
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
  const settle = () => evaluate(`(async () => {
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
    await document.fonts.ready;
    await frame();
    const animations = document.getAnimations().filter(a => a.effect?.getComputedTiming().iterations !== Infinity);
    await Promise.allSettled(animations.map(a => a.finished));
    await frame();
  })()`);
  const audit = async label => {
    await settle();
    const data = await evaluate(`(${measure})()`);
    if (data.width !== width || data.height !== height || data.theme !== theme) throw new Error("Viewport or theme did not apply");
    const state = { label, ...data };
    report.states.push(state);
    Object.assign(state, auditGeometry(data));
  };
  const click = async (label, selector, expected) => {
    const point = await until(`${label} button ${selector}`, () => evaluate(`(${measure})(${JSON.stringify(selector)})`));
    if (!point.hit || point.clipped || point.left < 0 || point.top < 0 || point.right > width || point.bottom > height)
      throw new Error(`Cannot click ${label}: ${JSON.stringify(point)}`);
    if (await evaluate(expected)) throw new Error(`${label} postcondition was already true`);
    const { x, y } = point;
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    for (const type of ["mousePressed", "mouseReleased"]) {
      await send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
    }
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 0, y: 0 });
    await until(`${label} state change`, () => evaluate(expected));
    report.clicks.push({ label, selector, x, y });
    await audit(label);
    if (!await evaluate(expected)) throw new Error(`${label} state reverted`);
  };
  const shot = async name => {
    if (name !== "failure") {
      await until("notifications to clear", () => evaluate(`!document.querySelector('.toast-item')`));
      await settle();
    }
    const filename = `${width}x${height}-${theme}-${name}.png`;
    const { data } = await send("Page.captureScreenshot", { format: "png", fromSurface: true });
    const png = Buffer.from(data, "base64");
    if (png.readUInt32BE(16) !== width || png.readUInt32BE(20) !== height) throw new Error(`Wrong screenshot size: ${filename}`);
    writeFileSync(join(dir, filename), png);
    report.screenshots.push(filename);
  };
  await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: theme }] });
  const { identifier } = await send("Page.addScriptToEvaluateOnNewDocument", { source: `(${bootstrap})('${server}', '${theme}')` });
  try {
    await send("Page.navigate", { url });
    const entry = byId("mode-switch-assistant");
    await until("desktop demo", () => shown(entry));
    await settle();
    if (await shown(stage)) throw new Error("Expected a fresh demo work page before entering the assistant");
    await click("chat", entry, visible(`${stage} .asst-composer-wrap`));
    await shot("chat");
    // Verify simplified 3-tab center switcher labels (对话 / 记忆 / 能力) and zero retired copy or ugly sidebar sleeping block
    const navCheck = await evaluate(`(() => {
      const labels = Array.from(document.querySelectorAll('.v3-asst-switcher button'), b => b.textContent.trim());
      const hasUglySleeping = Boolean(document.querySelector('[data-testid="sidebar-sleeping-sessions"]'));
      const text = document.body.innerText || '';
      const banned = ['\u8fde\u63a5\u5668', '\u5b9a\u65f6\u4e0e\u8fde\u63a5', '\u5de5\u5177\u7bb1', '\u914d\u7f6e'].filter(w => text.includes(w));
      return { labels, hasUglySleeping, banned };
    })()`);
    if (navCheck.labels.join("/") !== "对话/记忆/能力") throw new Error(`Unexpected center switcher tabs: ${navCheck.labels.join("/")}`);
    if (navCheck.hasUglySleeping) throw new Error("Removed sidebar-sleeping-sessions reappeared");
    if (navCheck.banned.length) throw new Error(`Retired UI wording visible: ${navCheck.banned.join(", ")}`);

    if (await shown(profile)) await click("hide profile", toggle, `!${visible(profile)}`);
    await click("show profile", toggle, visible(profile));
    await shot("profile");
    await click("hide profile again", toggle, `!${visible(profile)}`);
    await click("memories", memoriesBtn, visible(byId("assistant-inline-memories-space")));
    await shot("memories");
    await click("abilities", abilitiesBtn, visible(abilities));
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
    await click("channels", byId("assistant-space-tab-connectors"), visible(byId("assistant-connector-space")));
    const back = `!${visible(drawer)} && ${visible(`${stage} .asst-composer-wrap`)}`;
    await click("close channels", close, back);
    await click("settings", byId("assistant-inline-config-btn"), visible(byId("assistant-inline-config-space")));
    await shot("settings");
    await click("close settings", close, back);
    await click("reopen abilities", abilitiesBtn, visible(abilities));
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
    ensureHealthy();
  } catch (e) {
    if (!report.errors.includes(e.message)) report.errors.push(e.message);
    await shot("failure").catch(() => {});
  } finally {
    await send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
    await send("Page.navigate", { url: "about:blank" });
  }
}

async function main() {
  const { values } = parseArgs({ args: normalizeCliArgs(), options: {
    "screenshots-dir": { type: "string" }, "dist-dir": { type: "string" }, chrome: { type: "string" }, help: { type: "boolean" },
  } });
  if (values.help) return console.log("ui-qa-clickthrough.mjs [--screenshots-dir PATH] [--dist-dir PATH] [--chrome PATH]");
  const executable = browserPath(values.chrome || process.env.CHROME_PATH || process.env.CHROME_BIN);
  const dist = resolve(values["dist-dir"] ?? join(REPO_ROOT, "apps/desktop/dist"));
  const server = demoEndpoint(dist);
  const dir = resolve(values["screenshots-dir"] ?? join(REPO_ROOT, "dist/ui-qa"));
  mkdirSync(dir, { recursive: true });
  const tmp = join(REPO_ROOT, "dist");
  mkdirSync(tmp, { recursive: true });
  const profileDir = mkdtempSync(join(tmp, "ui-browser-"));
  const reports = [];
  let http, browser, client, current;
  const stop = () => browser?.kill("SIGTERM");
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    http = await serve(dist);
    const url = `http://${LOOPBACK}:${http.address().port}/`;
    browser = spawn(executable, ["--headless=new", `--user-data-dir=${profileDir}`, `--remote-debugging-address=${LOOPBACK}`,
      "--remote-debugging-port=0", "--no-first-run", "--no-default-browser-check", "--disable-background-networking",
      "--disable-component-update", "--disable-sync", "--disable-extensions", "--disable-dev-shm-usage", "about:blank"], { stdio: "ignore" });
    client = await connect(browser, profileDir, (method, params) => { if (current) diagnostics(current, method, params); });
    for (const domain of ["Page", "Runtime", "Network", "Log"]) await client.send(`${domain}.enable`);
    await client.send("Runtime.addBinding", { name: "qaToast" });
    const { product } = await client.send("Browser.getVersion");
    console.log(`[ui] ${product} demo://pocket -> ${server} | ${dir}`);
    for (const [width, height] of viewports) for (const theme of themes) {
      current = { width, height, theme, clicks: [], states: [], toasts: [], screenshots: [], errors: [] };
      reports.push(current);
      await exercise(client.send, url, server, dir, current);
      const label = `${width}x${height} ${theme}`;
      if (current.errors.length) console.error(`[ui] FAIL ${label} ${current.errors.join(" | ")}`);
      else console.log(`[ui] PASS ${label} ${current.clicks.length} clicks, ${current.states.reduce((s, v) => s + v.pairs, 0)} pairs, max center offset ${Math.max(...current.states.map(v => v.offset))}px`);
      const complete = reports.length === viewports.length * themes.length;
      const passed = complete && reports.every(r => !r.errors.length);
      writeFileSync(join(dir, "results.json"), JSON.stringify({ product, server, complete, passed, reports }, null, 2));
    }
    const failures = reports.filter(r => r.errors.length);
    if (failures.length) throw new Error(`${failures.length}/${reports.length} scenarios failed. See ${join(dir, "results.json")}`);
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
    http?.closeAllConnections();
    http?.close();
    rmSync(profileDir, { recursive: true, force: true, maxRetries: 3 });
  }
}

if (isDirectRun(import.meta.url)) main().catch(error => { console.error(`[ui] FAIL ${error.message}`); process.exitCode = 1; });
