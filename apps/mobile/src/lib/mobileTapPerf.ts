/**
 * Pure mobile tap-latency, render-stability, and request-coalescing primitives.
 *
 * Kept strictly free of React Native runtime imports so every invariant is
 * deterministically unit-testable in Node and reusable across screens without
 * expanding legacy ratcheted files.
 */
import type { Agent, Device } from "@herdr-pocket/protocol";
import type { PrimaryActionIntent } from "./mobileBottomBoundary";
import { classifyMobileToolIconName, type MobileTraceTimelineEntry, type MobileTraceToolIconName } from "./mobileCompanion.ts";
import { classifyBackgroundTaskAction, shouldRenderBottomThinkingIndicator } from "./mobileMusePhysics.ts";

export { classifyBackgroundTaskAction, shouldRenderBottomThinkingIndicator };

/**
 * Short freshness window (ms) for coalescing redundant background tab-focus REST
 * reloads (needs-you / bot rooms / project-bot overview) across rapid tab switches.
 * Pull-to-refresh and explicit mutations bypass this via `{ force: true }`.
 */
export const MOBILE_FOCUS_RELOAD_COALESCE_TTL_MS = 4_000;

/**
 * Short freshness window (ms) for coalescing overlapping welcome + online-effect
 * `GET /v1/assistant` calls triggered on the same reconnect cycle.
 */
export const MOBILE_ASSISTANT_LOAD_COALESCE_TTL_MS = 1_200;

/**
 * Memoizes a Zustand selector with two tiers of work elimination:
 * 1. O(1) input-reference short-circuit (`sameInputs`) so unrelated store slices
 *    (`rttMs`, `direct`, `link`, streaming chunks) skip scanning entirely.
 * 2. Structural string signature comparison so volatile field ticks (`preview`,
 *    `lastSeenAt`, `costUsd`, `runtime`) return the exact previous value reference
 *    and trigger zero React re-renders.
 */
export function createRefGuardedSelector<Input, Value>(
  sameInputs: (prev: Input, next: Input) => boolean,
  signature: (input: Input) => string,
  project: (input: Input) => Value,
): (input: Input) => Value {
  let hasPrev = false;
  let prevInput!: Input;
  let prevKey = "";
  let prevValue!: Value;
  return (input: Input): Value => {
    if (hasPrev && sameInputs(prevInput, input)) {
      return prevValue;
    }
    const key = signature(input);
    if (!hasPrev || key !== prevKey) {
      prevKey = key;
      prevValue = project(input);
      hasPrev = true;
    }
    prevInput = input;
    return prevValue;
  };
}

/**
 * Narrow structural signature for the tab-bar / inbox badge count.
 * Ignores volatile preview text, timestamps, cost, and runtime telemetry.
 */
export function selectLiveInboxCountSig(
  agents: Record<string, Agent[]>,
  devices: Record<string, Device>,
): string {
  let sig = "";
  for (const hostId in agents) {
    const list = agents[hostId];
    if (!list) continue;
    for (let i = 0; i < list.length; i += 1) {
      const a = list[i]!;
      if (a.isShell || a.exitedToShell || a.dormant) continue;
      sig += `${a.key}:${a.deviceId}:${devices[a.deviceId]?.online ? 1 : 0}:${a.status === "blocked" ? 1 : 0}:${a.interaction || a.errored || a.statusKind ? 1 : 0}|`;
    }
  }
  return sig;
}

/**
 * Narrow signature for `DevicesScreen`.
 * Online hosts ignore `lastSeenAt` heartbeat bumps; offline devices bucket `lastSeenAt`
 * to whole minutes so 10s presence pings cause zero screen re-renders.
 */
export function selectDevicesListSig(devices: Record<string, Device>): string {
  const keys = Object.keys(devices).sort();
  let sig = "";
  for (let i = 0; i < keys.length; i += 1) {
    const d = devices[keys[i]!]!;
    const offlineBucket = d.online ? 0 : Math.floor((d.lastSeenAt ?? 0) / 60_000);
    sig += `${d.id}:${d.kind}:${d.online ? 1 : 0}:${d.name}:${d.platform ?? ""}:${d.version ?? ""}:${offlineBucket}|`;
  }
  return sig;
}

/** Zero-allocation count of online host devices (avoids `Object.values().filter()` per tick). */
export function selectOnlineHostsCount(devices: Record<string, Device>): number {
  let count = 0;
  for (const id in devices) {
    const d = devices[id];
    if (d && d.kind === "host" && d.online) count += 1;
  }
  return count;
}

/** Primitive `"online/total"` summary string for Settings rows (zero object allocation). */
export function selectSettingsHostSummarySig(devices: Record<string, Device>): string {
  let total = 0;
  let online = 0;
  for (const id in devices) {
    const d = devices[id];
    if (!d || d.kind !== "host") continue;
    total += 1;
    if (d.online) online += 1;
  }
  return total > 0 ? `${online}/${total}` : "0/0";
}

/** Narrow signature for `RestartSettingsCard` host selector (ignores viewers & heartbeat timestamps). */
export function selectRestartHostsSig(devices: Record<string, Device>): string {
  const keys = Object.keys(devices).sort();
  let sig = "";
  for (let i = 0; i < keys.length; i += 1) {
    const d = devices[keys[i]!]!;
    if (d.kind !== "host") continue;
    sig += `${d.id}:${d.name}:${d.online ? 1 : 0}|`;
  }
  return sig;
}

/**
 * Compares only the `Agent` fields actually displayed by `ExperimentalSessionChrome`
 * so volatile heartbeats (`preview`, `updatedAt`, `costUsd`, `runtime`, `subagents`)
 * never re-render the session detail header.
 */
export function sameSessionChromeAgentFields(prev: Agent, next: Agent): boolean {
  if (prev === next) return true;
  return (
    prev.key === next.key &&
    prev.deviceId === next.deviceId &&
    prev.name === next.name &&
    prev.title === next.title &&
    prev.harness === next.harness &&
    prev.isShell === next.isShell &&
    prev.status === next.status &&
    prev.statusKind === next.statusKind &&
    prev.errored === next.errored &&
    prev.where === next.where &&
    prev.cwd === next.cwd &&
    prev.model === next.model &&
    prev.interaction?.kind === next.interaction?.kind
  );
}

/**
 * Computes the press-lock `turnKey` for the V3 composer primary button.
 *
 * - For `stop` (or empty draft), binds strictly to `${turn}:${status}:${working}` so a
 *   Stop→Send morph or stale-turn Stop tap is always rejected safely.
 * - For `send` when the user already has draft text/pictures, decouples from benign
 *   `working -> idle` transitions so finishing a turn during the 50–150ms finger-down
 *   window NEVER swallows an intentional Send tap. Cross-session switches remain fully
 *   protected by `targetKey`, `sessionKey`, `sessionClearedAt`, and `programPid`.
 */
export function resolveV3PrimaryActionTurnKey(input: {
  intent: PrimaryActionIntent;
  hasDraft: boolean;
  turn?: number | null;
  status: string;
  workingEffective: boolean;
}): string {
  if (input.intent === "send" && input.hasDraft) {
    return "draft-send";
  }
  return `${input.turn ?? 0}:${input.status}:${input.workingEffective ? 1 : 0}`;
}

/**
 * Returns true ONLY when the V3 primary action button actually morphed from Stop
 * (`prevShownStop === true`) to non-Stop because the active turn ended naturally.
 * Prevents locking out Send for 350ms when the user already had draft text (button
 * was always Send and never morphed).
 */
export function shouldNoteV3NaturalEnd(
  prevShownStop: boolean,
  nextShownStop: boolean,
  workingEffective: boolean,
): boolean {
  return prevShownStop && !nextShownStop && !workingEffective;
}

/**
 * Resolves the collapsible header label for Mobile `AssistantExecChain`.
 *
 * While an execution trace is live AND expanded (`isLive && open`), the active running
 * thinking row or live bottom footer ALREADY serves as the single authoritative live
 * status indicator. Using a clean group heading here avoids stacking a duplicate
 * `"已调用工具，正在思考下一步 · 正在分析结果并规划下一步…"` banner above `"深度推演中"` / `"思考中…"`.
 * When collapsed (`!open`) or settled (`!isLive`), the full `summary` is preserved verbatim.
 */
export function resolveMobileExecHeaderSummary(input: {
  isLive: boolean;
  open: boolean;
  hasLiveBodyIndicator: boolean;
  toolCount: number;
  summary: string;
}): string {
  if (input.isLive && input.open && input.hasLiveBodyIndicator) {
    return input.toolCount > 0 ? `执行过程 · ${input.toolCount} 步` : "思考过程";
  }
  return input.summary;
}

export type MobileExecHeaderIconName =
  | MobileTraceToolIconName
  | "message-text-outline"
  | "calendar-check-outline"
  | "book-open-variant"
  | "folder-outline"
  | "keyboard-return"
  | "close-circle-outline";

export interface MobileExecHeaderIconState {
  readonly useSpinner: boolean;
  readonly iconName: MobileExecHeaderIconName;
  readonly isError: boolean;
}

/** Classifies a mobile tool step title into a semantic MaterialCommunityIcons glyph for trace headers. */
export function classifyMobileSemanticHeaderIcon(
  title: string,
  baseIcon?: MobileTraceToolIconName,
  rawInput?: unknown,
): MobileExecHeaderIconName {
  const bgTask = classifyBackgroundTaskAction(title, rawInput);
  if (bgTask) {
    if (bgTask.action === "cancel") return "close-circle-outline";
    if (bgTask.action === "send_input") return "keyboard-return";
    return "console";
  }
  if (/取消后台任务/i.test(title)) return "close-circle-outline";
  if (/向后台任务输入/i.test(title)) return "keyboard-return";
  if (/查看后台任务/i.test(title)) return "console";
  if (/飞书|微信|企微|钉钉|\bqq\b|群聊|私聊|社交|social|feishu|wechat|wecom|dingtalk/i.test(title)) {
    return "message-text-outline";
  }
  if (/日历|日程|提醒|定时|排期|schedule|remind|calendar|timer|cron/i.test(title)) {
    return "calendar-check-outline";
  }
  if (/记忆|记住|回忆|手账|memory|remember|recall/i.test(title)) {
    return "book-open-variant";
  }
  if (baseIcon && baseIcon !== "wrench-outline") return baseIcon;
  const classified = classifyMobileToolIconName(title);
  if (classified !== "wrench-outline") return classified;
  if (/消息|回复|message/i.test(title)) {
    return "message-text-outline";
  }
  if (/目录|列出|文件列表|\bls\b|list_dir|list_files|glob/i.test(title)) {
    return "folder-outline";
  }
  return "wrench-outline";
}

/**
 * Resolves the header icon for Mobile `AssistantExecChain`:
 * - Guarantees at most ONE live `<ActivityIndicator>` across header + expanded rows + footer.
 * - While live without a header spinner, shows the active/running tool's semantic icon (or thinking icon).
 * - When settled, shows the LAST-CALLED TOOL'S semantic icon (matching Desktop & Agent Chat parity),
 *   falling back to `head-lightbulb-outline` for pure thinking turns.
 */
export function resolveMobileExecHeaderIcon(input: {
  readonly isLive: boolean;
  readonly open: boolean;
  readonly entries: readonly Pick<MobileTraceTimelineEntry, "kind" | "title" | "iconName" | "status">[];
  readonly hasRunningThinking: boolean;
  readonly hasRunningTool: boolean;
  readonly liveShowFooter: boolean;
  readonly footerUsesSpinner: boolean;
}): MobileExecHeaderIconState {
  const bodyHasSpinner = Boolean(input.open && (input.hasRunningThinking || input.hasRunningTool));
  const footerHasSpinner = Boolean(input.liveShowFooter && input.footerUsesSpinner);
  const useSpinner = Boolean(input.isLive && !bodyHasSpinner && !footerHasSpinner);

  let runningTool: Pick<MobileTraceTimelineEntry, "kind" | "title" | "iconName" | "status"> | null = null;
  let lastTool: Pick<MobileTraceTimelineEntry, "kind" | "title" | "iconName" | "status"> | null = null;
  for (let i = input.entries.length - 1; i >= 0; i -= 1) {
    const entry = input.entries[i]!;
    if (entry.kind !== "tool") continue;
    if (!lastTool) lastTool = entry;
    if (!runningTool && entry.status === "running") runningTool = entry;
    if (lastTool && runningTool) break;
  }

  const chosen = input.isLive ? (runningTool ?? lastTool) : lastTool;
  if (!chosen) {
    return { useSpinner, iconName: "head-lightbulb-outline", isError: false };
  }
  return {
    useSpinner,
    iconName: classifyMobileSemanticHeaderIcon(chosen.title, chosen.iconName),
    isError: Boolean(!input.isLive && chosen.status === "error"),
  };
}

export interface CoalescedGateRunOptions {
  /** Bypass short freshness TTL and start a fresh request if none is currently in-flight for the same key. */
  force?: boolean;
  /** Completely bypass both in-flight deduplication and TTL (e.g. isolated unit tests passing custom `fetchImpl`). */
  bypass?: boolean;
  /** Optional wall-clock override for deterministic tests. */
  now?: number;
}

export interface CoalescedAsyncGate<Result> {
  run: (
    key: string,
    loader: () => Promise<Result>,
    fallbackFreshValue: () => Result,
    opts?: CoalescedGateRunOptions,
  ) => Promise<Result>;
  invalidate: (key?: string) => void;
}

/**
 * Single-flight + short-TTL request coalescer.
 * Deduplicates concurrent identical calls into one network round-trip and suppresses
 * redundant back-to-back focus reloads within `ttlMs`, while never swallowing errors
 * or caching failed attempts.
 */
export function createCoalescedAsyncGate<Result>(ttlMs: number): CoalescedAsyncGate<Result> {
  const inFlight = new Map<string, Promise<Result>>();
  const lastOkAt = new Map<string, number>();

  return {
    run(key, loader, fallbackFreshValue, opts) {
      if (opts?.bypass) {
        return loader();
      }
      const now = opts?.now ?? Date.now();
      const pending = inFlight.get(key);
      if (pending && !opts?.force) {
        return pending;
      }
      if (!opts?.force && ttlMs > 0) {
        const lastOk = lastOkAt.get(key);
        if (lastOk !== undefined && now - lastOk < ttlMs) {
          return Promise.resolve(fallbackFreshValue());
        }
      }
      let task!: Promise<Result>;
      task = loader().then(
        (res) => {
          if (inFlight.get(key) === task) {
            inFlight.delete(key);
            lastOkAt.set(key, opts?.now ?? Date.now());
          }
          return res;
        },
        (err) => {
          if (inFlight.get(key) === task) {
            inFlight.delete(key);
          }
          throw err;
        },
      );
      inFlight.set(key, task);
      return task;
    },
    invalidate(key) {
      if (key === undefined) {
        inFlight.clear();
        lastOkAt.clear();
      } else {
        inFlight.delete(key);
        lastOkAt.delete(key);
      }
    },
  };
}
