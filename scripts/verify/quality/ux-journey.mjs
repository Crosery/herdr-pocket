/**
 * Workbench → assistant → the same selected session, against the desktop build.
 * Only the built-in demo transport is allowed; no input is sent to a session.
 */
import { join } from "node:path";
import { withQaBrowser } from "../ui-qa-clickthrough.mjs";
import {
  LOOPBACK, UX_THEMES, UX_VIEWPORTS, clickVisibleSelector, demoBootstrapScript, detectDemoServerUrl,
  evalValue, percentile, resolveChromeBinary, serveDistStatic, settleFrames, waitUntil,
} from "../scorecard/chromeHarness.mjs";
import { round2 } from "../scorecard/rubric.mjs";

const assistant = '[data-testid="mode-switch-assistant"]';
const selected = ".v3-sidebar .v3-agent.selected[data-agent-key]";
const journey = [
  { state: "workbench" },
  { state: "assistant", click: assistant },
  { state: "restored", click: selected },
];

// Executed in Chromium. Catch even a transient error toast between two frames.
function observeToasts() {
  const selector = '.toast-item,[role="alert"],[data-testid="toast"]';
  function check(el) {
    if (el?.matches(".error,[data-tone=error]") || /not\s*found|\b(?:404|500)\b|uncaught|unhandled/i.test(el?.textContent ?? "")) {
      window.reportJourneyToast("error");
    }
  }
  new MutationObserver(records => {
    for (const record of records) {
      for (const node of [record.target, ...record.addedNodes]) {
        const el = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
        check(el?.closest(selector));
        if (node !== record.target) el?.querySelectorAll(selector).forEach(check);
      }
    }
  }).observe(document, { childList: true, subtree: true, characterData: true });
}

function readView(entrySelector, rowSelector) {
  const visible = el => el?.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
    el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0;
  const find = selector => [...document.querySelectorAll(selector)].find(visible);
  const entry = find(entrySelector);
  const rows = [...document.querySelectorAll(rowSelector)].filter(visible);
  if (!entry || rows.length !== 1 || !rows[0].dataset.agentKey) return null;
  const active = entry.getAttribute("aria-current") === "page";
  const stage = find('[data-testid="pure-assistant-stage"]');
  const work = find(".v3-tabs-right");
  const session = rows[0].dataset.agentKey;
  if (work && !stage && !active) return { view: "workbench", session };
  if (!work && active && visible(stage?.querySelector(".asst-composer-wrap textarea"))) return { view: "assistant", session };
  return null;
}

// No scrolling, coordinate clamping or rounding. A partially visible control counts
// as clipped even inside a scrollport. Entirely scrolled-out rows are not visible.
function inspectSurface() {
  const controls = 'button,a[href],input,textarea,select,[role="button"],[role="tab"],[role="switch"],[role="menuitem"],[tabindex="0"]';
  const surfaces = '[role="dialog"],.pk-modal,.v3-dot-drawer,.v3-dot-card,.session-portal-pip-card-shell,[data-testid="ai-browser-floating-pip"]';
  const name = el => el?.dataset.testid || el?.classList.value || el?.tagName || "none";
  const clipped = [], occluded = [];
  let totalControls = 0, totalSurfaces = 0;
  for (const el of document.querySelectorAll(controls + "," + surfaces)) {
    if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
    const { left, right, top, bottom } = el.getBoundingClientRect();
    if (right <= left || bottom <= top) continue;
    let x0 = 0, x1 = innerWidth, y0 = 0, y1 = innerHeight;
    const outside = () => left < x0 || right > x1 || top < y0 || bottom > y1;
    let clipper = outside() ? "viewport" : null;
    for (let p = el.parentElement; p; p = p.parentElement) {
      const r = p.getBoundingClientRect();
      const css = getComputedStyle(p);
      if (css.overflowX !== "visible") {
        x0 = Math.max(x0, r.left);
        x1 = Math.min(x1, r.right);
      }
      if (css.overflowY !== "visible") {
        y0 = Math.max(y0, r.top);
        y1 = Math.min(y1, r.bottom);
      }
      if (outside()) clipper ??= name(p);
    }
    if (left >= x1 || right <= x0 || top >= y1 || bottom <= y0) continue;
    if (el.matches(controls)) totalControls++;
    else totalSurfaces++;
    if (clipper) clipped.push({ control: name(el), clipper, left, right, top, bottom, bounds: { x0, x1, y0, y1 } });
    const hit = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
    if (!el.contains(hit)) occluded.push({ control: name(el), coveredBy: name(hit) });
  }
  return {
    width: innerWidth, height: innerHeight, theme: document.documentElement.dataset.theme,
    totalControls, totalSurfaces, clippedCount: clipped.length, occludedCount: occluded.length, clipped, occluded,
    horizontalOverflowPx: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
  };
}

async function traverse(send, url, demo, viewport, cell) {
  const { width, height } = viewport;
  const { theme } = cell;
  await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: theme }] });
  await send("Runtime.addBinding", { name: "reportJourneyToast" });
  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `(${demoBootstrapScript})(${JSON.stringify(demo)}, ${JSON.stringify(theme)}); (${observeToasts})();`,
  });
  const read = () => evalValue(send, `(${readView})(${JSON.stringify(assistant)}, ${JSON.stringify(selected)})`);
  let initialSession;
  for (const { state, click } of journey) {
    const expected = state === "assistant" ? "assistant" : "workbench";
    if (click) {
      if ((await read())?.view === expected) throw new Error(state + ": transition already active");
      // CDP mouse dispatch alone is not proof: the intended control must receive a trusted click.
      await evalValue(send, `(() => {
        window.journeyHit = false;
        document.addEventListener("click", e => {
          window.journeyHit = e.isTrusted && !!e.target.closest(${JSON.stringify(click)});
        }, { capture: true, once: true });
      })()`);
    }
    const start = performance.now();
    if (!click) await send("Page.navigate", { url });
    else if (!await clickVisibleSelector(send, click) || !await evalValue(send, "window.journeyHit")) {
      throw new Error(state + ": intended control did not receive a click");
    }
    await waitUntil(state, async () => (await read())?.view === expected);
    await settleFrames(send);
    const ms = round2(performance.now() - start);
    // Measure click-to-paint above, but judge geometry only once transitions settle.
    await evalValue(send, `Promise.allSettled(document.getAnimations()
      .filter(a => a.playState === "running" && a.effect?.getComputedTiming().iterations !== Infinity)
      .map(a => a.finished)).then(() => true)`);
    await settleFrames(send);
    const view = await read();
    if (view?.view !== expected || (click && initialSession !== view.session)) throw new Error(state + ": view or selected session changed");
    initialSession ??= view.session;
    const audit = await evalValue(send, `(${inspectSurface})()`);
    if (audit.width !== width || audit.height !== height || audit.theme !== theme || !audit.totalControls) {
      throw new Error(state + ": missing controls or incorrect viewport/theme");
    }
    cell.steps.push({ state, ms, ...audit });
    cell.totalControls += audit.totalControls;
    cell.clippedCount += audit.clippedCount;
    cell.occludedCount += audit.occludedCount;
    if (audit.clippedCount || audit.occludedCount || audit.horizontalOverflowPx) {
      cell.errors.push(`${state}: clipped=${audit.clippedCount}, occluded=${audit.occludedCount}, overflow=${audit.horizontalOverflowPx}px`);
    }
  }
}

async function runCell(chrome, url, demo, viewport, theme) {
  const { label, width, height } = viewport;
  const cell = {
    viewportLabel: label, viewport: `${width}x${height}`, theme, steps: [], errors: [],
    totalControls: 0, clippedCount: 0, occludedCount: 0,
  };
  const start = performance.now();
  let dispatch;
  const onEvent = (method, p) => {
    // The loopback server adds a same-origin connect CSP. Also intercept HTTP(S)
    // resources before they leave Chromium, including scripts and navigations.
    if (method === "Fetch.requestPaused") {
      const local = p.request.url.startsWith(url);
      if (!local) cell.errors.push("Non-local request blocked");
      dispatch(local ? "Fetch.continueRequest" : "Fetch.failRequest", {
        requestId: p.requestId, ...(!local && { errorReason: "BlockedByClient" }),
      }).catch(() => cell.errors.push("Request interception failed"));
    } else if (method === "Runtime.exceptionThrown") cell.errors.push("Uncaught page error");
    else if (method === "Runtime.consoleAPICalled" && ["error", "assert"].includes(p.type)) cell.errors.push("console." + p.type);
    else if (method === "Runtime.bindingCalled" && p.name === "reportJourneyToast") cell.errors.push("Error toast");
    else if (method === "Network.responseReceived" && p.response.status >= 400) cell.errors.push("HTTP " + p.response.status);
    else if (method === "Network.loadingFailed" && !p.canceled) cell.errors.push("Loading failed: " + p.errorText);
    else if (method === "Log.entryAdded" && p.entry.level === "error") cell.errors.push("Browser error: " + p.entry.source);
  };
  try {
    await withQaBrowser(chrome, async send => {
      dispatch = send;
      for (const domain of ["Page", "Runtime", "Log", "Network", "Fetch"]) await send(domain + ".enable");
      await traverse(send, url, demo, viewport, cell);
    }, onEvent);
  } catch (error) {
    cell.errors.push(error.message);
  }
  cell.elapsedMs = round2(performance.now() - start);
  cell.ok = cell.steps.length === journey.length && !cell.errors.length;
  return cell;
}

export async function measureJourney(rootDir) {
  const cells = [], errors = [];
  const dist = join(rootDir, "apps", "desktop", "dist");
  let server;
  try {
    const demo = detectDemoServerUrl(dist);
    const chrome = resolveChromeBinary();
    if (!chrome) throw new Error("Missing Chromium; set CHROME_PATH");
    server = await serveDistStatic(dist);
    const url = `http://${LOOPBACK}:${server.address().port}/`;
    for (const viewport of UX_VIEWPORTS) {
      for (const theme of UX_THEMES) {
        const cell = await runCell(chrome, url, demo, viewport, theme);
        cells.push(cell);
        for (const error of cell.errors) errors.push(`${viewport.label}/${theme}: ${error}`);
      }
    }
  } catch (error) {
    errors.push(error.message.replaceAll(dist, "apps/desktop/dist"));
  } finally {
    server?.closeAllConnections();
    server?.close();
  }
  const interactions = cells.flatMap(cell => cell.steps.slice(1).map(step => step.ms));
  const matrixSize = UX_VIEWPORTS.length * UX_THEMES.length;
  const complete = matrixSize > 0 && cells.length === matrixSize &&
    interactions.length === matrixSize * journey.filter(step => step.click).length &&
    interactions.every(ms => Number.isFinite(ms) && ms > 0);
  const ok = complete && !errors.length && cells.every(cell => cell.ok);
  return { ok, cells, errors, interactionP95Ms: complete ? percentile(interactions, 95) : null };
}
