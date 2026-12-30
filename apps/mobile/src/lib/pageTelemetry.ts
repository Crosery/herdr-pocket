/**
 * Pure L1 -> L2 -> L3 hierarchical mobile page telemetry (zero React Native / Expo imports so it
 * can be unit-tested directly in Node).
 */

export interface MobilePageContext {
  l1: string;
  l2?: string;
  l3?: string;
  pagePath: string;
}

export type MobilePageEmit = (
  kind: string,
  msg: string,
  data?: Record<string, unknown>,
) => void;

export interface MobilePageTracker {
  onRoute(pathname: string, segments?: readonly string[], meta?: Record<string, unknown>): MobilePageContext;
  setContext(next: { l1: string; l2?: string; l3?: string; meta?: Record<string, unknown> }): MobilePageContext;
  pushL3(surface: string, meta?: Record<string, unknown>): MobilePageContext;
  popL3(surface: string): MobilePageContext;
  getCurrent(): MobilePageContext;
  trackAction(action: string, data?: Record<string, unknown>): void;
  reset(): void;
}

const MAX_L1_LEN = 32;
const MAX_L2_LEN = 48;
const MAX_L3_LEN = 64;
const MAX_L3_STACK = 16;

const ROUTE_GROUP_RE = /^\([^)]+\)$/;
const DYNAMIC_PARAM_RE = /^\[.*\]$/;
const STATIC_SLUG_RE = /^[a-z][a-z-]{0,23}$/;
const HEX_ONLY_RE = /^[0-9a-f]{8,}$/i;
const SECRET_PREFIX_RE = /^(?:sk|hp|pk|ghp|gho|xox|eyj)[-_]/i;

const AGENT_SUBROUTES = new Set(["chat", "terminal", "term", "files", "subs", "info"]);

function redactMobileText(raw: string): string {
  return raw
    .replace(/\/Users\/[^/\s"'`]+/g, "~")
    .replace(/\/home\/[^/\s"'`]+/g, "~")
    .replace(/[A-Za-z]:\\Users\\[^\\\s"'`]+/g, "~")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 ***")
    .replace(/\bhp_[A-Za-z0-9_-]{8,}/g, "hp_***")
    .replace(/\bsk-(?:ant-)?[A-Za-z0-9_-]{8,}/g, "sk-***")
    .replace(/\bAIza[0-9A-Za-z_-]{16,}/g, "AIza***")
    .replace(/\b(?:ghp|gho|github_pat|xox[baprs])_[0-9A-Za-z_-]{8,}/g, "***")
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "jwt***")
    .replace(/\b(https?:\/\/)[^/\s@]+@/gi, "$1***@")
    .replace(/\b(https?:\/\/[^\s?#]+)[?#][^\s]*/gi, "$1")
    .replace(/([?&#](?:token|key|api_key|apikey|secret|password|code|sig|signature|auth)=)[^&\s"']+/gi, "$1***")
    .replace(/(\/[pj]\/)[A-Za-z0-9_-]{4,}/g, "$1***")
    .replace(/\b[A-Z]{4}-\d{4}\b/g, "****-****");
}

function sanitizeSegment(raw: string | undefined, maxLen: number): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = redactMobileText(raw)
    .replace(/[\r\n\t\x00-\x1f\x7f]+/g, " ")
    .replace(/\s*\/+\s*/g, "·")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen)
    .trim();
  return cleaned || undefined;
}

function safeRouteSlug(rawPart: string | undefined, templateSeg?: string, fallback = ":id"): string {
  if (templateSeg && DYNAMIC_PARAM_RE.test(templateSeg)) return ":id";
  if (!rawPart) return fallback;
  if (DYNAMIC_PARAM_RE.test(rawPart)) return ":id";
  if (
    STATIC_SLUG_RE.test(rawPart) &&
    !HEX_ONLY_RE.test(rawPart) &&
    !SECRET_PREFIX_RE.test(rawPart) &&
    rawPart !== "index"
  ) {
    return rawPart;
  }
  return ":id";
}

function buildContext(l1: string, l2?: string, l3?: string): MobilePageContext {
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

/** Sanitizes and normalizes an L1[/L2[/L3]] mobile page path. */
export function normalizeMobilePagePath(l1: string, l2?: string, l3?: string): string {
  return buildContext(l1, l2, l3).pagePath;
}

/**
 * Deterministically classifies an Expo Router `pathname` (and optional `segments`) into a
 * privacy-safe `{ l1, l2, l3, pagePath }` hierarchy, replacing all dynamic IDs, agent keys,
 * tokens, pair codes, and file paths with safe placeholders.
 */
export function classifyMobileRoute(
  pathname: string,
  segments?: readonly string[],
): MobilePageContext {
  const rawPathname = typeof pathname === "string" ? pathname : "";
  const noQuery = rawPathname.split(/[?#]/, 1)[0] ?? "";
  const rawParts = noQuery
    .split("/")
    .map((p) => p.trim())
    .filter(Boolean);
  const parts = rawParts.filter((p) => !ROUTE_GROUP_RE.test(p));
  const segParts = (Array.isArray(segments) ? segments : []).filter(
    (s) => typeof s === "string" && s.length > 0 && !ROUTE_GROUP_RE.test(s),
  );

  const head = (parts[0] ?? segParts[0] ?? "").toLowerCase();

  if (!head || head === "index") {
    return buildContext("tabs", "assistant");
  }

  if (head === "agents") {
    if (parts.length <= 1 && segParts.length <= 1) {
      return buildContext("tabs", "agents");
    }
    const sub = parts[2]?.toLowerCase();
    const l3 = sub && AGENT_SUBROUTES.has(sub) ? (sub === "term" ? "terminal" : sub) : undefined;
    return buildContext("agent", "detail", l3);
  }

  if (head === "agent") {
    const rawSub = parts[2]?.toLowerCase();
    if (rawSub && AGENT_SUBROUTES.has(rawSub)) {
      return buildContext("agent", "detail", rawSub === "term" ? "terminal" : rawSub);
    }
    if (segParts.length >= 3) {
      return buildContext("agent", "detail", safeRouteSlug(parts[2], segParts[2]));
    }
    return buildContext("agent", "detail");
  }

  if (head === "files") {
    return buildContext("agent", "detail", "files");
  }

  if (head === "devices") {
    if (parts.length <= 1 && segParts.length <= 1) {
      return buildContext("tabs", "devices");
    }
    const l2 = safeRouteSlug(parts[1], segParts[1]);
    const l3 = parts[2] ? safeRouteSlug(parts[2], segParts[2]) : undefined;
    return buildContext("devices", l2, l3);
  }

  if (head === "settings") {
    if (parts.length <= 1 && segParts.length <= 1) {
      return buildContext("tabs", "settings");
    }
    const l2 = safeRouteSlug(parts[1], segParts[1]);
    const l3 = parts[2] ? safeRouteSlug(parts[2], segParts[2]) : undefined;
    return buildContext("settings", l2, l3);
  }

  if (head === "display-settings") {
    return buildContext("settings", "display");
  }

  if (head === "voiceprint") {
    return buildContext("settings", "voiceprint");
  }

  if (head === "assistant-config") {
    const l3 = parts[1] ? safeRouteSlug(parts[1], segParts[1]) : undefined;
    return buildContext("settings", "assistant", l3);
  }

  if (head === "assistant") {
    const l2 = parts[1] ? safeRouteSlug(parts[1], segParts[1]) : "chat";
    return buildContext("assistant", l2);
  }

  if (head === "pair" || head === "scan") {
    return buildContext("pair", "scan");
  }

  if (head === "pair-new") {
    return buildContext("pair", "invite");
  }

  if (head === "join") {
    return buildContext("pair", "join");
  }

  if (head === "connect") {
    return buildContext("onboarding", "connect");
  }

  const l1 = safeRouteSlug(parts[0], segParts[0], "unknown");
  const l2 = parts[1] ? safeRouteSlug(parts[1], segParts[1]) : undefined;
  const l3 = parts[2] ? safeRouteSlug(parts[2], segParts[2]) : undefined;
  return buildContext(l1, l2, l3);
}

/**
 * Creates a lightweight, bounded mobile L1/L2/L3 page telemetry tracker that emits `page.leave`
 * (with `dwellMs`) and `page.enter` (with `prevPagePath`) on transitions and enriches actions via
 * `trackAction`.
 */
export function createMobilePageTracker(
  emit: MobilePageEmit,
  now: () => number = () => Date.now(),
): MobilePageTracker {
  let base: { l1: string; l2?: string; l3?: string; meta?: Record<string, unknown> } | null = null;
  const l3Stack: Array<{ surface: string; meta?: Record<string, unknown> }> = [];
  let active: MobilePageContext | null = null;
  let enteredAt = 0;

  const reconcile = (explicitMeta?: Record<string, unknown>): MobilePageContext => {
    const b = base ?? { l1: "unknown" };
    const top = l3Stack.length > 0 ? l3Stack[l3Stack.length - 1] : undefined;
    const next = buildContext(b.l1, b.l2, top ? top.surface : b.l3);

    if (active && active.pagePath === next.pagePath) {
      if (explicitMeta?.forceRecord === true) {
        emit("ui.page", "page.reenter", {
          ...explicitMeta,
          l1: next.l1,
          ...(next.l2 ? { l2: next.l2 } : {}),
          ...(next.l3 ? { l3: next.l3 } : {}),
          pagePath: next.pagePath,
        });
      }
      return { ...active };
    }

    const ts = now();
    const prev = active;
    if (prev) {
      const dwellMs = Math.max(0, Math.round(ts - enteredAt));
      emit("ui.page", "page.leave", {
        ...prev,
        dwellMs,
      });
    }

    active = next;
    enteredAt = ts;

    const metaSource = top ? top.meta : (explicitMeta ?? b.meta);
    emit("ui.page", "page.enter", {
      ...(metaSource ?? {}),
      l1: next.l1,
      ...(next.l2 ? { l2: next.l2 } : {}),
      ...(next.l3 ? { l3: next.l3 } : {}),
      pagePath: next.pagePath,
      ...(prev ? { prevPagePath: prev.pagePath } : {}),
    });

    return { ...next };
  };

  const getCurrent = (): MobilePageContext => {
    if (!active) return { l1: "unknown", pagePath: "unknown" };
    return { ...active };
  };

  return {
    onRoute(pathname: string, segments?: readonly string[], meta?: Record<string, unknown>): MobilePageContext {
      const classified = classifyMobileRoute(pathname, segments);
      base = { l1: classified.l1, l2: classified.l2, l3: classified.l3, meta };
      return reconcile(meta);
    },
    setContext(next: { l1: string; l2?: string; l3?: string; meta?: Record<string, unknown> }): MobilePageContext {
      base = { l1: next.l1, l2: next.l2, l3: next.l3, meta: next.meta };
      return reconcile(next.meta);
    },
    pushL3(surface: string, meta?: Record<string, unknown>): MobilePageContext {
      const clean = sanitizeSegment(surface, MAX_L3_LEN);
      if (!clean) return getCurrent();
      if (l3Stack.length >= MAX_L3_STACK) {
        const dropped = l3Stack.shift();
        emit("ui.page", "page.l3_stack_overflow", {
          evictedSurface: dropped?.surface,
          maxDepth: MAX_L3_STACK,
        });
      }
      l3Stack.push({ surface: clean, meta });
      return reconcile(meta);
    },
    popL3(surface: string): MobilePageContext {
      const clean = sanitizeSegment(surface, MAX_L3_LEN);
      if (!clean || l3Stack.length === 0) return getCurrent();
      for (let i = l3Stack.length - 1; i >= 0; i -= 1) {
        if (l3Stack[i]!.surface === clean) {
          l3Stack.splice(i, 1);
          return reconcile();
        }
      }
      return getCurrent();
    },
    getCurrent,
    trackAction(action: string, data?: Record<string, unknown>): void {
      const cur = getCurrent();
      const safeAction = sanitizeSegment(action, 80) ?? "action";
      emit("ui.action", safeAction, {
        ...(data ?? {}),
        l1: cur.l1,
        ...(cur.l2 ? { l2: cur.l2 } : {}),
        ...(cur.l3 ? { l3: cur.l3 } : {}),
        pagePath: cur.pagePath,
      });
    },
    reset(): void {
      base = null;
      l3Stack.length = 0;
      active = null;
      enteredAt = 0;
    },
  };
}

let mobileCorrSeq = 0;

export function createMobileTelemetryCorrId(prefix = "mc"): string {
  mobileCorrSeq += 1;
  const rand = Math.floor(Math.random() * 0xffff)
    .toString(36)
    .padStart(3, "0");
  return `${prefix.replace(/[^a-z0-9_-]/gi, "").slice(0, 6) || "mc"}_${mobileCorrSeq.toString(36)}_${rand}`;
}

/** Emits a privacy-safe anonymous UI/state transition event on native mobile (zero content/paths/secrets). */
export function recordMobileUiTransition(
  emit: MobilePageEmit,
  ev: {
    domain: string;
    action: string;
    trigger: "user_touch" | "user_key" | "auto" | "remount" | "stream" | "system";
    outcome?: "ok" | "fail" | "cancel" | "triggered";
    prevState?: string | boolean;
    nextState?: string | boolean;
    blockKind?: string;
    surface?: string;
    reasonCode?: string;
    corrId?: string;
  },
): string {
  const corrId = ev.corrId?.replace(/[^a-zA-Z0-9_.:-]/g, "_").slice(0, 32) || createMobileTelemetryCorrId("mt");
  const domain = sanitizeSegment(ev.domain, 24)?.replace(/[^a-zA-Z0-9_.-]/g, "_") || "ui";
  const action = sanitizeSegment(ev.action, 40)?.replace(/[^a-zA-Z0-9_.-]/g, "_") || "transition";
  emit(`ui.${domain}`, action, {
    trigger: ev.trigger,
    outcome: ev.outcome ?? "ok",
    corrId,
    ...(ev.prevState !== undefined ? { prevState: typeof ev.prevState === "boolean" ? ev.prevState : sanitizeSegment(ev.prevState, 24) } : {}),
    ...(ev.nextState !== undefined ? { nextState: typeof ev.nextState === "boolean" ? ev.nextState : sanitizeSegment(ev.nextState, 24) } : {}),
    ...(ev.blockKind ? { blockKind: sanitizeSegment(ev.blockKind, 24) } : {}),
    ...(ev.surface ? { surface: sanitizeSegment(ev.surface, 24) } : {}),
    ...(ev.reasonCode ? { reasonCode: sanitizeSegment(ev.reasonCode, 32) } : {}),
  });
  return corrId;
}
