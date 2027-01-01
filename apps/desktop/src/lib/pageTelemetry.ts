import type { Agent, SpaceInfo } from "@herdr-pocket/protocol";
import { logger, redact } from "./log";
import { workspace } from "./workspaceAccess";
import type { ShellState } from "./workspaceModel";
import { allAgents, liveStore } from "./store";

export interface PageTelemetryContext {
  l1: string;
  l2?: string;
  l3?: string;
  pagePath: string;
}

export interface SetPageContextInput {
  l1: string;
  l2?: string;
  l3?: string;
  meta?: Record<string, unknown>;
}

interface BasePageState {
  l1: string;
  l2?: string;
  l3?: string;
  meta?: Record<string, unknown>;
}

interface L3StackEntry {
  surface: string;
  meta?: Record<string, unknown>;
}

const MAX_L1_LEN = 32;
const MAX_L2_LEN = 48;
const MAX_L3_LEN = 64;
const MAX_L3_STACK = 16;

let baseContext: BasePageState | null = null;
const l3Stack: L3StackEntry[] = [];
let activeContext: PageTelemetryContext | null = null;
let enteredAt = 0;
let clock: () => number = () => Date.now();
const pageContextListeners = new Set<(ctx: PageTelemetryContext) => void>();

/** Subscribes to privacy-safe page context transitions (L1/L2/L3 view changes). */
export function onPageContextChanged(listener: (ctx: PageTelemetryContext) => void): () => void {
  pageContextListeners.add(listener);
  return () => {
    pageContextListeners.delete(listener);
  };
}

function sanitizeSegment(raw: string | undefined, maxLen: number): string | undefined {
  if (typeof raw !== "string") return undefined;
  let cleaned = redact(raw)
    .replace(/\/home\/[^/\s"'`]+/g, "~")
    .replace(/\b(https?:\/\/)[^/\s@]+@/gi, "$1***@")
    .replace(/\b(https?:\/\/[^\s?#]+)[?#][^\s]*/gi, "$1")
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "jwt***")
    .replace(/[\r\n\t\x00-\x1f\x7f]+/g, " ")
    .replace(/\s*\/+\s*/g, "·")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return undefined;
  if (cleaned.length > maxLen) {
    cleaned = cleaned.slice(0, maxLen).trim();
  }
  return cleaned || undefined;
}

function buildContext(l1: string, l2?: string, l3?: string): PageTelemetryContext {
  const s1 = sanitizeSegment(l1, MAX_L1_LEN) ?? "unknown";
  const s2 = sanitizeSegment(l2, MAX_L2_LEN);
  const s3 = sanitizeSegment(l3, MAX_L3_LEN);
  const pagePath = [s1, s2, s3].filter(Boolean).join("/");
  return {
    l1: s1,
    ...(s2 ? { l2: s2 } : {}),
    ...(s3 ? { l3: s3 } : {}),
    pagePath,
  };
}

/** Sanitizes and normalizes a hierarchical L1[/L2[/L3]] page path (never leaks secrets or local paths). */
export function normalizePagePath(l1: string, l2?: string, l3?: string): string {
  return buildContext(l1, l2, l3).pagePath;
}

function reconcile(explicitMeta?: Record<string, unknown>): PageTelemetryContext {
  const base = baseContext ?? { l1: "unknown" };
  const topOverlay = l3Stack.length > 0 ? l3Stack[l3Stack.length - 1] : undefined;
  const effectiveL3 = topOverlay ? topOverlay.surface : base.l3;
  const next = buildContext(base.l1, base.l2, effectiveL3);

  if (activeContext && activeContext.pagePath === next.pagePath) {
    if (explicitMeta?.forceRecord === true) {
      logger.info("ui.page", "page.reenter", {
        ...explicitMeta,
        l1: next.l1,
        ...(next.l2 ? { l2: next.l2 } : {}),
        ...(next.l3 ? { l3: next.l3 } : {}),
        pagePath: next.pagePath,
      });
    }
    return { ...activeContext };
  }

  const now = clock();
  const prev = activeContext;
  if (prev) {
    const dwellMs = Math.max(0, Math.round(now - enteredAt));
    logger.info("ui.page", "page.leave", {
      ...prev,
      dwellMs,
    });
  }

  activeContext = next;
  enteredAt = now;

  const metaSource = topOverlay ? topOverlay.meta : (explicitMeta ?? base.meta);
  logger.info("ui.page", "page.enter", {
    ...(metaSource ?? {}),
    l1: next.l1,
    ...(next.l2 ? { l2: next.l2 } : {}),
    ...(next.l3 ? { l3: next.l3 } : {}),
    pagePath: next.pagePath,
    ...(prev ? { prevPagePath: prev.pagePath } : {}),
  });

  for (const listener of pageContextListeners) {
    try {
      listener({ ...next });
    } catch {
      // Never allow an observer to disrupt page telemetry.
    }
  }

  return { ...next };
}

/** Sets the base L1/L2/(optional L3) page context, emitting page.leave + page.enter on path change. */
export function setPageContext(next: SetPageContextInput): PageTelemetryContext {
  baseContext = {
    l1: next.l1,
    l2: next.l2,
    l3: next.l3,
    meta: next.meta,
  };
  return reconcile(next.meta);
}

/** Pushes an L3 overlay surface (modal, popover, drawer, peek, palette) onto the bounded overlay stack. */
export function pushL3Surface(surface: string, meta?: Record<string, unknown>): PageTelemetryContext {
  const clean = sanitizeSegment(surface, MAX_L3_LEN);
  if (!clean) return getCurrentPageContext();
  if (l3Stack.length >= MAX_L3_STACK) {
    const dropped = l3Stack.shift();
    logger.warn("ui.page", "page.l3_stack_overflow", {
      evictedSurface: dropped?.surface,
      maxDepth: MAX_L3_STACK,
    });
  }
  l3Stack.push({ surface: clean, meta });
  return reconcile(meta);
}

/** Pops a matching L3 overlay surface and restores the underlying L3 or L1/L2 page with exact dwellMs. */
export function popL3Surface(surface: string): PageTelemetryContext {
  const clean = sanitizeSegment(surface, MAX_L3_LEN);
  if (!clean || l3Stack.length === 0) return getCurrentPageContext();
  for (let i = l3Stack.length - 1; i >= 0; i -= 1) {
    if (l3Stack[i]!.surface === clean) {
      l3Stack.splice(i, 1);
      return reconcile();
    }
  }
  return getCurrentPageContext();
}

/** Returns a defensive copy of the current hierarchical page context. */
export function getCurrentPageContext(): PageTelemetryContext {
  if (!activeContext) {
    return { l1: "unknown", pagePath: "unknown" };
  }
  return { ...activeContext };
}

/** Derives privacy-safe L1/L2/L3 page telemetry context from desktop `shellStore` + `liveStore` state. */
export function deriveShellPageContext(
  shell: ShellState,
  agentsMap: Record<string, Agent[]>,
  spacesMap?: Record<string, readonly SpaceInfo[]>,
): SetPageContextInput {
  const paletteL3 = shell.palette ? `palette:${shell.palette}` : undefined;

  if (shell.settings !== null) {
    const l3 = paletteL3 ?? (shell.settingsSubTab ? `subtab:${shell.settingsSubTab}` : undefined);
    return {
      l1: "settings",
      l2: `settings:${shell.settings}`,
      ...(l3 ? { l3 } : {}),
      meta: {
        section: shell.settings,
        ...(shell.settingsSubTab ? { subTab: shell.settingsSubTab } : {}),
      },
    };
  }

  if (shell.browserHubOpen) {
    return {
      l1: "browserHub",
      l2: "spaces",
      ...(paletteL3 ? { l3: paletteL3 } : {}),
      meta: { tabCount: shell.tabs.length },
    };
  }

  let activeId: string | null;
  if (shell.selectedSpace) {
    const agentByKey = new Map<string, Agent>();
    for (const a of allAgents(agentsMap)) agentByKey.set(a.key, a);
    activeId = workspace().activeTabIdForSpace(shell, (k) => agentByKey.get(k), spacesMap);
  } else {
    activeId =
      shell.active && shell.tabs.some((t) => t.id === shell.active)
        ? shell.active
        : (shell.tabs[0]?.id ?? null);
  }

  const activeTab = activeId ? (shell.tabs.find((t) => t.id === activeId) ?? null) : null;
  const splitCount = activeTab ? workspace().tabLeaves(activeTab).length : 0;
  const focusedLeaf = activeTab ? workspace().focusedLeafOfTab(activeTab) : null;
  const zoomed = Boolean(activeTab?.split?.zoomedPaneId);

  let l1 = "work";
  let l2 = "empty";
  let l3: string | undefined = paletteL3;

  if (focusedLeaf) {
    const c = focusedLeaf.content;
    switch (c.kind) {
      case "agent":
        l2 = c.mode === "term" ? "agent:term" : "agent:chat";
        break;
      case "web":
        l2 = "web:native";
        break;
      case "ai-browser":
        l2 = "web:ai";
        break;
      case "portal":
        l2 = "portal";
        break;
      case "file":
        l2 = "file";
        break;
      case "diff":
        l2 = "git";
        break;
    }
    if (!l3 && shell.panel) {
      l3 = `aside:${shell.panel}`;
    }
  } else if (shell.panel === "assistant") {
    l1 = "assistant";
    l2 = "assistant:chat";
  } else if (shell.panel === "files") {
    l1 = "work";
    l2 = "file";
  } else if (shell.panel === "git") {
    l1 = "work";
    l2 = "git";
  } else if (!l3 && shell.panel === "subagent") {
    l3 = "aside:subagent";
  }

  return {
    l1,
    l2,
    ...(l3 ? { l3 } : {}),
    meta: {
      tabCount: shell.tabs.length,
      splitCount,
      ...(shell.panel ? { panel: shell.panel } : {}),
      ...(zoomed ? { zoomed: true } : {}),
    },
  };
}

/**
 * Subscribes directly to `shellStore` and `liveStore` (zero React re-renders) to track every
 * Desktop shell L1/L2/L3 view transition automatically.
 */
export function subscribeDesktopShellPageTelemetry(): () => void {
  const shellStore = workspace().store;
  let prevAgents = liveStore.get().agents;
  let prevSpaces = liveStore.get().spaces;

  const sync = () => {
    const shell = shellStore.get();
    const live = liveStore.get();
    prevAgents = live.agents;
    prevSpaces = live.spaces;
    setPageContext(deriveShellPageContext(shell, live.agents, live.spaces));
  };

  sync();

  const offShell = shellStore.subscribe(sync);
  const offLive = liveStore.subscribe(() => {
    const shell = shellStore.get();
    if (shell.settings !== null || shell.browserHubOpen || !shell.selectedSpace) return;
    const live = liveStore.get();
    if (Object.is(live.agents, prevAgents) && Object.is(live.spaces, prevSpaces)) return;
    sync();
  });

  return () => {
    offShell();
    offLive();
  };
}

/** Overrides internal timestamp clock for deterministic unit tests (omit to restore `Date.now`). */
export function setPageTelemetryClockForTest(fn?: () => number): void {
  clock = fn ?? (() => Date.now());
}

/** Resets all internal page telemetry state cleanly for unit tests. */
export function resetPageTelemetryForTest(): void {
  baseContext = null;
  l3Stack.length = 0;
  activeContext = null;
  enteredAt = 0;
  clock = () => Date.now();
}
