/**
 * Focused lifecycle & action helpers for standalone local CEF tabs in `AiBrowserTabPane.tsx`.
 *
 * Encodes three resilience invariants as pure, directly testable units:
 * 1. Guarded CEF resize: cancels both pending timer and late in-flight `cefTabResize` promises
 *    when the tab closes or switches (`alive && getCurrentTabId() === reqTabId`).
 * 2. Typed CEF navigation outcome (`CefNavigateOutcome`): surfaces failures cleanly to
 *    `navigateToUrl` so `loadFailure` + exponential backoff retry fire and `navSeq` never
 *    increments on failed navigations.
 * 3. Standalone local CEF actions: routes screenshot capture (`cefTabFramePng`), external
 *    browser opening (`openExternalUrl`), and space deletion (skipping hostd `finish` RPC when
 *    no hostd `space || portalItem` exists) without misrouting into hostd CDP.
 */
import type { CefTabSummary } from "./bridge";

export type CefNavigateOutcome =
  | { ok: true; tab: CefTabSummary }
  | { ok: false; error: string };

export interface ScheduleGuardedCefResizeOptions {
  reqTabId: string;
  width: number;
  height: number;
  dpr: number;
  delayMs?: number;
  getCurrentTabId: () => string | null;
  resize: (tabId: string, width: number, height: number, dpr: number) => Promise<CefTabSummary>;
  onResized: (next: CefTabSummary) => void;
  setTimeoutFn?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeoutFn?: (id: ReturnType<typeof setTimeout>) => void;
}

const DEFAULT_CEF_RESIZE_DEBOUNCE_MS = 90;

export function scheduleGuardedCefResize(opts: ScheduleGuardedCefResizeOptions): () => void {
  const {
    reqTabId,
    width,
    height,
    dpr,
    delayMs = DEFAULT_CEF_RESIZE_DEBOUNCE_MS,
    getCurrentTabId,
    resize,
    onResized,
    setTimeoutFn = (fn, ms) => setTimeout(fn, ms),
    clearTimeoutFn = (id) => clearTimeout(id),
  } = opts;
  let alive = true;
  const timer = setTimeoutFn(() => {
    if (!alive || getCurrentTabId() !== reqTabId) return;
    void resize(reqTabId, width, height, dpr)
      .then((next) => {
        if (!alive || getCurrentTabId() !== reqTabId) return;
        onResized(next);
      })
      .catch(() => {});
  }, delayMs);
  return () => {
    alive = false;
    clearTimeoutFn(timer);
  };
}

export interface ExecuteCefNavigateOptions {
  targetUrl: string;
  currentTab: CefTabSummary | null;
  navigateExisting: (tabId: string, url: string) => Promise<CefTabSummary>;
  createTab: (url: string) => Promise<CefTabSummary>;
  attachSurface?: (tab: CefTabSummary) => Promise<boolean>;
  onTabReady: (tab: CefTabSummary) => void;
  onSurfaceAttached?: (ok: boolean) => void;
  onErrorToast?: (msg: string) => void;
}

export async function executeCefNavigate(
  opts: ExecuteCefNavigateOptions,
): Promise<CefNavigateOutcome> {
  try {
    if (opts.currentTab) {
      const next = await opts.navigateExisting(opts.currentTab.tabId, opts.targetUrl);
      opts.onTabReady(next);
      return { ok: true, tab: next };
    }
    const created = await opts.createTab(opts.targetUrl);
    opts.onTabReady(created);
    if (opts.attachSurface) {
      const attached = await opts.attachSurface(created);
      opts.onSurfaceAttached?.(attached);
    }
    return { ok: true, tab: created };
  } catch (err) {
    const error = (err as Error)?.message || "CEF 打开页面失败";
    opts.onErrorToast?.(error);
    return { ok: false, error };
  }
}

export interface LocalCefScreenshotOptions {
  standaloneCefTabId: string | null;
  captureCefPng: (tabId: string) => Promise<string>;
  normalizePng: (raw: string | null | undefined) => string | null;
  downloadPng: (dataUrl: string) => void;
  runHostdScreenshot: () => Promise<{ ok?: boolean; screenshotPath?: string } | null | undefined>;
  toast: (msg: string, isError?: boolean) => void;
}

export async function runBrowserScreenshotAction(opts: LocalCefScreenshotOptions): Promise<boolean> {
  if (opts.standaloneCefTabId) {
    try {
      const raw = await opts.captureCefPng(opts.standaloneCefTabId);
      const dataUrl = opts.normalizePng(raw);
      if (!dataUrl) {
        opts.toast("未能截取当前页面画面", true);
        return false;
      }
      opts.downloadPng(dataUrl);
      opts.toast("已保存页面截图 PNG");
      return true;
    } catch (err) {
      opts.toast((err as Error)?.message || "保存页面截图失败", true);
      return false;
    }
  }
  const res = await opts.runHostdScreenshot();
  if (res?.ok && res.screenshotPath) {
    opts.toast(`截图已保存：${res.screenshotPath}`);
    return true;
  }
  return Boolean(res?.ok);
}

export interface OpenExternalBrowserLinkOptions {
  standaloneCef: boolean;
  currentUrl: string;
  openExternal: (url: string) => Promise<void>;
  runHostdPopout: () => Promise<unknown>;
  toast: (msg: string, isError?: boolean) => void;
}

export async function runOpenExternalBrowserLinkAction(
  opts: OpenExternalBrowserLinkOptions,
): Promise<boolean> {
  if (opts.standaloneCef) {
    const target = opts.currentUrl.trim();
    if (!target || target === "about:blank") {
      opts.toast("当前页面没有可打开的网址", true);
      return false;
    }
    try {
      await opts.openExternal(target);
      opts.toast("已在系统浏览器打开该链接");
      return true;
    } catch (err) {
      opts.toast((err as Error)?.message || "在系统浏览器打开链接失败", true);
      return false;
    }
  }
  await opts.runHostdPopout();
  return true;
}

export interface DeleteBrowserSpaceOptions {
  cefTabId: string | null;
  hasHostdBacking: boolean;
  detachCefSurface?: (tabId: string) => Promise<unknown>;
  closeCefTab: (tabId: string) => Promise<unknown>;
  clearLocalCefState: () => void;
  runHostdFinish: () => Promise<{ ok?: boolean } | null | undefined>;
  toast: (msg: string, isError?: boolean) => void;
  onModalClose: () => void;
  onClosedSpace?: () => void;
}

export async function runDeleteBrowserSpaceAction(opts: DeleteBrowserSpaceOptions): Promise<boolean> {
  const hadCefTab = Boolean(opts.cefTabId);
  if (opts.cefTabId) {
    await opts.detachCefSurface?.(opts.cefTabId).catch(() => {});
    await opts.closeCefTab(opts.cefTabId).catch(() => {});
    opts.clearLocalCefState();
  }
  let closedOk = hadCefTab;
  if (opts.hasHostdBacking) {
    const res = await opts.runHostdFinish();
    closedOk = Boolean(res?.ok || hadCefTab);
  } else if (hadCefTab) {
    opts.toast("已删除浏览器空间");
  }
  opts.onModalClose();
  if (closedOk) opts.onClosedSpace?.();
  return closedOk;
}
