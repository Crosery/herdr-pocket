/**
 * Coercion, hardening, and enriched output adapter for the assistant's `run_action_chain` tool.
 * Absorbs real-world LLM schema mismatches BEFORE protocol validation while keeping every
 * desktop/browser safety invariant 100% non-bypassable.
 */
import {
  ACTION_CHAIN_ACTION_KINDS,
  ACTION_CHAIN_HANDOFF_SIGNAL,
  ACTION_CHAIN_MAX_CRITERIA_CHARS,
  ACTION_CHAIN_MAX_ID_CHARS,
  ACTION_CHAIN_MAX_LABEL_CHARS,
  type ActionChainActionKind,
  type ActionChainRunParams,
  type ActionChainRunResult,
  type DecisionBackendConfig,
  type NormalizedActionChainRun,
} from "@herdr-pocket/protocol";

const ACTION_KIND_SET = new Set<string>(ACTION_CHAIN_ACTION_KINDS);
const VALID_ACTION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/;
const HTTP_URL_RE = /^https?:\/\/[^\s"'<>]+$/i;
const BARE_WEB_URL_RE =
  /^(?:www\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+(?:\/[^\s"'<>]*)?$/i;
const NATIVE_APP_SUFFIX_RE = /\.(?:app|exe|dmg|pkg|msi)$/i;
const BROWSER_TARGET_ALIAS_RE =
  /^(?:browser|ai[\s_-]?browser|ai浏览器|内置浏览器|内置ai浏览器|网页浏览器|web|webpage|page|tab)$/i;
const OBJECTIVE_BROWSER_HINT_RE =
  /(?:ai[\s_-]?浏览器|内置浏览器|网页浏览器|打开网页|访问网站|浏览器里|推特|twitter|https?:\/\/)/i;
const OBJECTIVE_INLINE_URL_RE = /https?:\/\/[^\s"'<>，。！？、；：）】」』]+/i;
const OBJECTIVE_INLINE_DOMAIN_RE =
  /(?:^|[\s，。！？、；：（(\[「『])((?:www\.)?(?:x\.com|twitter\.com|github\.com|linux\.do|google\.com|bing\.com|zhihu\.com|bilibili\.com|youtube\.com|reddit\.com|v2ex\.com|wikipedia\.org)(?:\/[^\s"'<>，。！？、；：）】」』]*)?)/i;

const DESKTOP_KIND_ALIASES: Readonly<Record<string, ActionChainActionKind>> = {
  click: "desktop_click", left_click: "desktop_click", tap: "desktop_click",
  dblclick: "desktop_double_click", double_click: "desktop_double_click",
  right_click: "desktop_right_click", context_click: "desktop_right_click",
  type: "desktop_type", type_text: "desktop_type", input: "desktop_type", input_text: "desktop_type", fill: "desktop_type",
  hotkey: "desktop_hotkey", shortcut: "desktop_hotkey", press_key: "desktop_hotkey", press: "desktop_hotkey", key: "desktop_hotkey",
  scroll: "desktop_scroll", wheel: "desktop_scroll", drag: "desktop_drag",
  wait: "desktop_wait_stable", sleep: "desktop_wait_stable", wait_stable: "desktop_wait_stable",
  focus_app: "desktop_focus_app", activate_app: "desktop_focus_app", open_app: "desktop_focus_app",
  zoom_region: "desktop_zoom_region",
};

const BROWSER_KIND_ALIASES: Readonly<Record<string, ActionChainActionKind>> = {
  left_click: "click", tap: "click", double_click: "dblclick", context_click: "right_click",
  type: "desktop_type", type_text: "desktop_type", input: "desktop_type", input_text: "desktop_type",
  hotkey: "desktop_hotkey", shortcut: "desktop_hotkey", press_key: "desktop_hotkey", key: "desktop_hotkey",
  wheel: "scroll", sleep: "desktop_wait_stable", wait_stable: "desktop_wait_stable",
  goto: "navigate", open_url: "navigate",
};

const MODIFIER_ALIASES: Readonly<Record<string, "Meta" | "Control" | "Alt" | "Shift">> = {
  meta: "Meta", cmd: "Meta", command: "Meta", super: "Meta", win: "Meta", windows: "Meta", "⌘": "Meta",
  ctrl: "Control", control: "Control", "⌃": "Control",
  alt: "Alt", opt: "Alt", option: "Alt", "⌥": "Alt",
  shift: "Shift", "⇧": "Shift",
};

const KEY_ALIASES: Readonly<Record<string, string>> = {
  enter: "Return", return: "Return", "↵": "Return",
  esc: "Escape", escape: "Escape", tab: "Tab", space: "Space", spacebar: "Space",
  backspace: "Backspace", bs: "Backspace", del: "Delete", delete: "Delete",
  up: "ArrowUp", arrowup: "ArrowUp", down: "ArrowDown", arrowdown: "ArrowDown",
  left: "ArrowLeft", arrowleft: "ArrowLeft", right: "ArrowRight", arrowright: "ArrowRight",
};

const NO_TARGET_KINDS = new Set<string>([
  "desktop_hotkey", "desktop_scroll", "desktop_wait_stable", "desktop_focus_app",
  "press", "key_down", "key_up", "key_hold", "scroll", "navigate", "wait", "opencu_key", "opencu_scroll",
]);

const VERIFY_EXPECT_FIELDS = [
  "appNameContains", "windowTitleContains", "urlContains", "visibleTextContains", "absentTextContains",
] as const;

const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const trimString = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const isUrlLikeString = (raw: string): boolean => HTTP_URL_RE.test(raw) || (!NATIVE_APP_SUFFIX_RE.test(raw) && BARE_WEB_URL_RE.test(raw));
const joinStringList = (arr: unknown[], sep: string, maxLen: number): string | undefined =>
  arr.map((x) => (typeof x === "string" ? x.trim() : "")).filter(Boolean).join(sep).slice(0, maxLen) || undefined;

function coerceVerifyExpect(raw: unknown): unknown {
  const fromStr = (s: string) => (isUrlLikeString(s) ? { urlContains: s.slice(0, 256) } : { visibleTextContains: s.slice(0, 240) });
  if (typeof raw === "string") return raw.trim() ? fromStr(raw.trim()) : undefined;
  if (Array.isArray(raw)) {
    const joined = joinStringList(raw, " ", 256);
    return joined ? fromStr(joined) : undefined;
  }
  if (isRecord(raw)) {
    const out: Record<string, unknown> = { ...raw };
    for (const k of VERIFY_EXPECT_FIELDS) {
      if (Array.isArray(out[k])) out[k] = joinStringList(out[k] as unknown[], " ", 240);
    }
    return out;
  }
  return raw;
}

function coerceGoal(rawGoal: unknown): unknown {
  if (!isRecord(rawGoal)) return rawGoal;
  const out: Record<string, unknown> = { ...rawGoal };
  if (Array.isArray(out.doneCriteria)) out.doneCriteria = joinStringList(out.doneCriteria, "；", ACTION_CHAIN_MAX_CRITERIA_CHARS);
  if (Array.isArray(out.antiCriteria)) out.antiCriteria = joinStringList(out.antiCriteria, "；", ACTION_CHAIN_MAX_CRITERIA_CHARS);
  if (out.verifyExpect !== undefined) out.verifyExpect = coerceVerifyExpect(out.verifyExpect);
  return out;
}

function coerceTarget(input: Record<string, unknown>, browserEnabled: boolean): Record<string, unknown> | undefined {
  const topUrl = trimString(input.url);
  const topSpaceId = trimString(input.spaceId);
  const topPage = trimString(input.page);
  const topAppName = trimString(input.appName);
  const rawTarget = input.target;
  let target: Record<string, unknown> | undefined;

  if (typeof rawTarget === "string") {
    const s = rawTarget.trim();
    if (s) {
      target = HTTP_URL_RE.test(s)
        ? { mode: "browser", url: s }
        : isUrlLikeString(s)
          ? { mode: "browser", url: `https://${s}` }
          : BROWSER_TARGET_ALIAS_RE.test(s)
            ? { mode: "browser" }
            : { mode: "desktop", appName: s };
    }
  } else if (isRecord(rawTarget)) {
    target = { ...rawTarget };
    const modeStr = trimString(target.mode);
    if (modeStr && BROWSER_TARGET_ALIAS_RE.test(modeStr)) target.mode = "browser";
    if (!target.mode) {
      const appStr = trimString(target.appName);
      if (target.url || target.spaceId || target.page) target.mode = "browser";
      else if (appStr && BROWSER_TARGET_ALIAS_RE.test(appStr)) {
        target.mode = "browser";
        delete target.appName;
      }
    }
  } else if (rawTarget !== undefined && rawTarget !== null) {
    return rawTarget as unknown as Record<string, unknown>;
  }

  if (topUrl || topSpaceId || topPage || topAppName) {
    target = target ?? {};
    if (topUrl && !target.url) target.url = topUrl;
    if (topSpaceId && !target.spaceId) target.spaceId = topSpaceId;
    if (topPage && !target.page) target.page = topPage;
    if (topAppName && !target.appName) {
      if (!target.mode && BROWSER_TARGET_ALIAS_RE.test(topAppName)) target.mode = "browser";
      else target.appName = topAppName;
    }
    if (!target.mode) target.mode = target.url || target.spaceId || target.page ? "browser" : "desktop";
  }

  if (!target && browserEnabled) {
    const objective = typeof input.goal === "string"
      ? input.goal.trim()
      : isRecord(input.goal) && typeof input.goal.objective === "string"
        ? input.goal.objective.trim()
        : "";
    if (objective) {
      const explicitUrl = OBJECTIVE_INLINE_URL_RE.exec(objective)?.[0]?.replace(/[.,);]+$/, "");
      if (explicitUrl) return { mode: "browser", url: explicitUrl };
      const domain = OBJECTIVE_INLINE_DOMAIN_RE.exec(objective)?.[1]?.replace(/[.,);]+$/, "");
      if (domain) return { mode: "browser", url: `https://${domain}` };
      if (OBJECTIVE_BROWSER_HINT_RE.test(objective)) return { mode: "browser" };
    }
  }
  return target;
}

const normMod = (tok: string) => MODIFIER_ALIASES[tok.trim().toLowerCase()];
const normKey = (tok: string) => KEY_ALIASES[tok.trim().toLowerCase()] ?? tok.trim();

function coerceKeyFields(obj: Record<string, unknown>, kind: string): void {
  const isHoldChord = kind === "key_hold";
  const mods: string[] = [];
  const pushMod = (m: string) => {
    const val = normMod(m) ?? m.trim();
    if (val && !mods.includes(val)) mods.push(val);
  };
  if (Array.isArray(obj.modifiers)) {
    for (const item of obj.modifiers) if (typeof item === "string" && item.trim()) pushMod(item);
  }
  if (!isHoldChord && typeof obj.key === "string" && obj.key.includes("+") && obj.key.trim().length > 1) {
    const nonMods: string[] = [];
    for (const part of obj.key.split("+").map((p) => p.trim()).filter(Boolean)) {
      const mod = normMod(part);
      if (mod) pushMod(mod);
      else nonMods.push(normKey(part));
    }
    if (nonMods.length > 0) obj.key = nonMods[0];
  } else if (typeof obj.key === "string" && obj.key.trim()) {
    obj.key = normKey(obj.key);
  }
  if (!isHoldChord && Array.isArray(obj.keys)) {
    const nonMods: string[] = [];
    for (const rawK of obj.keys) {
      if (typeof rawK !== "string" || !rawK.trim()) continue;
      const mod = normMod(rawK);
      if (mod) pushMod(mod);
      else nonMods.push(normKey(rawK));
    }
    if (nonMods.length === 1 || (mods.length > 0 && nonMods.length > 0)) {
      if (!obj.key) obj.key = nonMods[0];
      delete obj.keys;
    }
  }
  if (mods.length > 0) obj.modifiers = mods;
}

function normalizeActionKind(raw: unknown, mode: "desktop" | "browser"): string | undefined {
  const s = trimString(raw);
  if (!s) return undefined;
  const low = s.toLowerCase();
  const aliasMap = mode === "browser" ? BROWSER_KIND_ALIASES : DESKTOP_KIND_ALIASES;
  return aliasMap[low] ?? (ACTION_KIND_SET.has(s) ? s : ACTION_KIND_SET.has(low) ? low : s);
}

function coerceMicroStep(raw: unknown, mode: "desktop" | "browser"): unknown {
  if (!isRecord(raw)) return raw;
  const out: Record<string, unknown> = { ...raw };
  const norm = normalizeActionKind(out.kind ?? out.tool ?? out.action ?? out.op ?? out.type, mode);
  if (norm) out.kind = norm;
  delete out.tool; delete out.action; delete out.op; delete out.type;
  if (typeof out.kind === "string") coerceKeyFields(out, out.kind);
  return out;
}

function synthesizeActionLabel(obj: Record<string, unknown>, kind: string): string {
  const desc = trimString(obj.description);
  if (desc) return desc.slice(0, ACTION_CHAIN_MAX_LABEL_CHARS);
  const key = trimString(obj.key);
  const mods = Array.isArray(obj.modifiers) ? obj.modifiers.filter((m): m is string => typeof m === "string") : [];
  if (key) return `${kind} (${[...mods, key].join("+")})`.slice(0, ACTION_CHAIN_MAX_LABEL_CHARS);
  const text = trimString(obj.text);
  if (text) return `${kind} "${text.slice(0, 24)}"`.slice(0, ACTION_CHAIN_MAX_LABEL_CHARS);
  const url = trimString(obj.url);
  if (url) return `${kind} ${url.slice(0, 40)}`.slice(0, ACTION_CHAIN_MAX_LABEL_CHARS);
  const appName = trimString(obj.appName);
  return (appName ? `${kind} ${appName}` : kind).slice(0, ACTION_CHAIN_MAX_LABEL_CHARS);
}

function coerceActions(rawActions: unknown, mode: "desktop" | "browser"): unknown {
  if (!Array.isArray(rawActions)) return rawActions;
  const seenIds = new Set<string>();
  const allocId = (index: number, rawId: unknown): string => {
    const c = trimString(rawId);
    if (c && c !== "none" && c.length <= ACTION_CHAIN_MAX_ID_CHARS && VALID_ACTION_ID_RE.test(c) && !seenIds.has(c)) {
      seenIds.add(c);
      return c;
    }
    let n = index + 1;
    while (seenIds.has(`act_${n}`)) n += 1;
    seenIds.add(`act_${n}`);
    return `act_${n}`;
  };

  return rawActions.map((item, idx) => {
    if (!isRecord(item)) return item;
    const out: Record<string, unknown> = { ...item };
    const normKind = normalizeActionKind(out.kind ?? out.tool ?? out.action ?? out.op ?? out.type, mode);
    if (normKind) out.kind = normKind;
    delete out.tool; delete out.action; delete out.op; delete out.type;
    out.id = allocId(idx, out.id);
    const kindStr = typeof out.kind === "string" ? out.kind : "action";
    coerceKeyFields(out, kindStr);
    if ((kindStr === "desktop_scroll" || kindStr === "scroll") && !out.scrollDelta) {
      const dx = typeof out.dx === "number" && Number.isFinite(out.dx) ? out.dx : 0;
      const dy = typeof out.dy === "number" && Number.isFinite(out.dy)
        ? out.dy : out.direction === "up" ? -420 : out.direction === "down" ? 420 : undefined;
      if (dy !== undefined || dx !== 0) out.scrollDelta = { dx, dy: dy ?? 0 };
      delete out.dx; delete out.dy; delete out.direction;
    }
    if (!out.targetMode) {
      if (NO_TARGET_KINDS.has(kindStr)) out.targetMode = "none";
      else if (out.point) out.targetMode = "point";
    }
    if (!trimString(out.label)) out.label = synthesizeActionLabel(out, kindStr);
    if (Array.isArray(out.microBatch)) out.microBatch = out.microBatch.map((s) => coerceMicroStep(s, mode));
    return out;
  });
}

/** Coerces loose LLM `run_action_chain` arguments BEFORE protocol validation without weakening safety. */
export function coerceActionChainToolInput(
  input: Record<string, unknown>,
  opts?: { browserEnabled?: boolean; backend?: DecisionBackendConfig | null },
): ActionChainRunParams {
  const target = coerceTarget(input, opts?.browserEnabled === true);
  const resolvedMode: "desktop" | "browser" = isRecord(target) && target.mode === "browser" ? "browser" : "desktop";
  const goal = coerceGoal(input.goal);
  const actions = input.actions !== undefined ? coerceActions(input.actions, resolvedMode) : undefined;
  return {
    goal: goal as ActionChainRunParams["goal"],
    ...(actions !== undefined ? { actions: actions as ActionChainRunParams["actions"] } : {}),
    ...(target !== undefined ? { target: target as ActionChainRunParams["target"] } : {}),
    ...(opts?.backend ? { backend: opts.backend } : {}),
  };
}

/** Enforces non-bypassable desktop/browser safety invariants on validated params before Hostd RPC dispatch. */
export function hardenActionChainParams(
  normalized: NormalizedActionChainRun,
  backend?: DecisionBackendConfig | null,
): ActionChainRunParams {
  const hardenedActions = normalized.actions.map(({ allowDestructive: _stripped, ...safeAct }) => safeAct);
  return {
    goal: {
      objective: normalized.goal.objective,
      doneCriteria: normalized.goal.doneCriteria,
      antiCriteria: normalized.goal.antiCriteria,
      ...(normalized.goal.verifyExpect ? { verifyExpect: normalized.goal.verifyExpect } : {}),
      textSlots: normalized.goal.textSlots,
      maxSteps: normalized.budgets.maxSteps,
      maxWallMs: normalized.budgets.maxWallMs,
      safetyPolicy: {
        blockDestructive: true,
        allowDestructive: false,
        blockPayment: true,
        blockAuthOrPassword: true,
        blockExternalSend: true,
        requireWindowFocusMatch: true,
        mouseWinsAbort: true,
        restoreCursorOnDone: normalized.goal.safetyPolicy.restoreCursorOnDone,
        extraRiskKeywords: normalized.goal.safetyPolicy.extraRiskKeywords,
      },
    },
    actions: hardenedActions,
    target: normalized.target,
    ...(backend ? { backend } : {}),
    budgets: normalized.budgets,
  };
}

/** Formats `ActionChainRunResult` with surface context, candidate count, reason, and recovery guidance. */
export function formatActionChainToolOutput(
  res: ActionChainRunResult,
  opts?: { targetMode?: "desktop" | "browser"; browserEnabled?: boolean; maxChars?: number },
): { out: string; step: string } {
  const maxChars = opts?.maxChars ?? 8_000;
  const lastTrace = Array.isArray(res.trace) && res.trace.length > 0 ? res.trace[res.trace.length - 1] : undefined;
  const isBrowserRun =
    opts?.targetMode === "browser" || Boolean(res.finalUrl) || res.finalApp === "AiBrowser" || lastTrace?.mode === "dom";
  const surface = [res.finalApp ?? "", res.finalWindowTitle ? `「${res.finalWindowTitle}」` : "", res.finalUrl ?? ""]
    .filter(Boolean)
    .join(" ");

  const lines = [
    `状态：${res.status}${res.handoffSignal ? ` ${res.handoffSignal}` : res.status === "handoff_required" ? ` ${ACTION_CHAIN_HANDOFF_SIGNAL}` : ""}`,
    `结论：${res.summary}`,
    `步数：${res.stepsExecuted} 步 · 耗时：${Math.round(res.elapsedMs)} ms` +
      (res.metrics
        ? `（观测 P50 ${res.metrics.observeP50Ms}ms / 决策 P50 ${res.metrics.decisionP50Ms}ms / 稳定早退 ${res.metrics.earlyExitSettles} 次）`
        : ""),
    surface ? `当前窗口/页面：${surface}` : "",
    lastTrace !== undefined ? `候选数：${lastTrace.candidateCount}（定位模式：${lastTrace.mode}）` : "",
    res.reason ? `原因：${res.reason}` : "",
  ].filter(Boolean);

  if (res.status === "escalate" || res.status === "budget_exhausted") {
    lines.push(
      isBrowserRun
        ? opts?.browserEnabled !== false
          ? "下一步建议：行动链已安全退让，请勿把操作推给用户或要求用户切前台/填写动作词表。请立即使用 browser_act（先 op='snapshot' 或 op='screenshot' 确认当前页面，再逐步 click/fill/press）继续完成任务；仅遇真实登录/验证码/支付再转交用户。"
          : "下一步建议：行动链已安全退让，请结合以上页面状态改用单步工具继续完成任务，不要直接放弃或要求用户手动填写动作词表。"
        : opts?.browserEnabled
          ? "下一步建议：行动链已安全退让，请勿直接放弃或要求用户切前台/填写动作词表。若是网页任务，请立即改用 browser_act（或 target={mode:'browser', url}）；若是原生桌面应用，请改用 computer_act（先 get_app_state 再单步操作）继续完成任务。"
          : "下一步建议：行动链已安全退让，请勿直接放弃或要求用户切前台/填写动作词表。请立即改用 computer_act（先 get_app_state 观察界面，再单步 click/type_text/press_key）继续完成任务。",
    );
  }

  return {
    out: lines.join("\n").slice(0, maxChars),
    step:
      res.status === "handoff_required"
        ? "行动链触发人工移交"
        : res.status === "escalate"
          ? `行动链升级接管（${res.stepsExecuted} 步）`
          : `执行行动链（${res.stepsExecuted} 步）`,
  };
}
