import type { Agent } from "@herdr-pocket/protocol";
import * as agentInfoMod from "../shell/agentInfo";
const { canUseChatUi, shouldDeferChatToTermForStartupGate } = agentInfoMod;
const shouldAutoSwitchShellToChat =
  typeof agentInfoMod.shouldAutoSwitchShellToChat === "function"
    ? agentInfoMod.shouldAutoSwitchShellToChat
    : (() => false);

/**
 * Display duration (ms) for the one-click "切回终端" undo toast shown after an automatic
 * ChatUI transition — gives the user comfortable time to revert without leaving a persistent banner.
 */
export const AUTO_CHAT_UNDO_TOAST_DURATION_MS = 4_500;

/** Upper bound on tracked per-agent controller entries to keep long-running desktop memory bounded. */
const MAX_TRACKED_AUTO_CHAT_KEYS = 512;

export type AutoChatAgentSnapshot = Pick<Agent, "key" | "isShell" | "harness" | "status"> & {
  exitedToShell?: boolean;
  dormant?: boolean;
  programPid?: number;
  sessionKey?: string;
  turn?: number;
  interaction?: Agent["interaction"];
  subscreen?: Agent["subscreen"];
};

export interface AutoChatForegroundState {
  documentVisible: boolean;
  windowFocused: boolean;
  isForeground: boolean;
}

export interface AutoChatEvalInput {
  agentKey: string;
  agent: AutoChatAgentSnapshot | null | undefined;
  autoSwitchEnabled: boolean;
  currentMode: "chat" | "term";
  /** SplitPaneSlot `visible` (not hidden by zoom or inactive split). */
  paneVisible: boolean;
  /** Hosting tab is currently active (`tabActive`). */
  tabActive: boolean;
  /** Pane holds focus within its tab (`isFocused`; defaults to true for single-pane tabs). */
  paneFocused?: boolean;
  /** `document.visibilityState === "visible"`. */
  documentVisible: boolean;
  /** `document.hasFocus()`. */
  windowFocused: boolean;
}

export interface AutoChatManualTermLock {
  programPid: number | null;
  sessionKey: string | null;
  bareShellEpoch: number;
}

export interface AutoChatPaneState {
  inBareShell: boolean;
  bareShellEpoch: number;
  armedFromBareShell: boolean;
  launchGeneration: number;
  currentProgramPid: number | null;
  currentSessionKey: string | null;
  armedLaunchGeneration: number | null;
  armedProgramPid: number | null;
  /** Remembered locked PID/sessionKey across a bare-shell return while the next launch identity is still pending. */
  pendingUnlockFromPid: number | null;
  pendingUnlockFromSessionKey: string | null;
  manualTermLock: AutoChatManualTermLock | null;
  autoSwitchedLaunch: {
    launchGeneration: number;
    programPid: number | null;
  } | null;
  lastDisarmReason: string | null;
}

export type AutoChatDecision =
  | {
      action: "none";
      reason: string;
      armedFromBareShell: boolean;
      windowVisible: boolean;
      programPid: number | null;
    }
  | {
      action: "switch_to_chat";
      agentKey: string;
      programPid: number | null;
      sessionKey: string | null;
      armedFromBareShell: true;
      windowVisible: true;
      hasSessionKey: boolean;
      turn: number;
      harness: string;
    }
  | {
      action: "defer_to_term";
      agentKey: string;
      programPid: number | null;
      harness: string;
      kind: string;
    };

export function normalizeProgramPid(pid: number | null | undefined): number | null {
  return typeof pid === "number" && Number.isFinite(pid) && pid > 0 ? Math.trunc(pid) : null;
}

export function normalizeSessionKey(sessionKey: string | null | undefined): string | null {
  if (typeof sessionKey !== "string") return null;
  const trimmed = sessionKey.trim();
  return trimmed ? trimmed : null;
}

/**
 * True when the pane is currently in a bare shell (plain terminal or exited back to shell)
 * rather than running a ChatUI-capable coding agent harness.
 */
export function isBareShellAgent(agent: AutoChatAgentSnapshot | null | undefined): boolean {
  if (!agent) return false;
  if (agent.isShell) return true;
  if (!agent.dormant && agent.exitedToShell) return true;
  return !canUseChatUi(agent);
}

/**
 * Deterministic ChatUI readiness predicate for automatic switching (zero time-window guessing).
 *
 * Requires:
 * - Supported non-shell agent harness (`canUseChatUi(agent)` and not bare shell)
 * - Not blocked and not inside an interactive prompt (`interaction`) or terminal `subscreen`
 * - Deterministic conversation readiness: bound `sessionKey` OR `turn > 0`
 */
export function isAgentDeterministicallyReadyForAutoChat(
  agent: AutoChatAgentSnapshot | null | undefined,
): boolean {
  if (!agent || isBareShellAgent(agent) || !canUseChatUi(agent)) return false;
  if (agent.status === "blocked" || Boolean(agent.interaction) || Boolean(agent.subscreen)) {
    return false;
  }
  const hasSessionKey = Boolean(agent.sessionKey?.trim());
  const hasTurn = typeof agent.turn === "number" && agent.turn > 0;
  return hasSessionKey || hasTurn;
}

/** Reads real browser/Tauri document visibility and OS window focus state. */
export function isForegroundWindowFocused(
  doc?: Pick<Document, "visibilityState" | "hasFocus"> | null,
): AutoChatForegroundState {
  const target = doc !== undefined ? doc : typeof document !== "undefined" ? document : null;
  if (!target) {
    return { documentVisible: false, windowFocused: false, isForeground: false };
  }
  const documentVisible = target.visibilityState === "visible";
  const windowFocused = typeof target.hasFocus === "function" ? Boolean(target.hasFocus()) : false;
  return {
    documentVisible,
    windowFocused,
    isForeground: documentVisible && windowFocused,
  };
}

/** True only when the pane, its hosting tab, the document, and the OS window are all foreground-focused. */
export function isPaneForegroundFocused(
  input: Pick<
    AutoChatEvalInput,
    "paneVisible" | "tabActive" | "paneFocused" | "documentVisible" | "windowFocused"
  >,
): boolean {
  return Boolean(
    input.paneVisible &&
      input.tabActive &&
      (input.paneFocused ?? true) &&
      input.documentVisible &&
      input.windowFocused,
  );
}

/**
 * Deterministic controller for opt-in `terminal.autoSwitchToChat` transitions:
 * 1. Bare-shell origin lock (`armedFromBareShell`): arms ONLY on a real bare-shell -> supported agent transition.
 *    Never re-arms on `blocked <-> idle`, `interaction`, `subscreen` jitter, or cold-starting an existing agent.
 * 2. Foreground focused pane gate: background/hidden/unfocused windows or inactive tabs never arm or trigger.
 * 3. Sticky manual-term lock per `(agentKey, programPid)`: explicit terminal switch (`Mod+E`, header toggle,
 *    undo toast, or remote sync to `term`) locks that launch until the pane genuinely returns to bare shell
 *    and starts a new `programPid` / launch.
 * 4. Immediate disarm on terminal user keyboard/input interaction after agent launch.
 * 5. Deterministic readiness (`sessionKey` bound or `turn > 0`, zero blind settle-timer jump to `session.unbound`).
 * 6. Strict one-shot per bare-shell -> agent launch.
 */
export class AutoChatSwitchController {
  private readonly entries = new Map<string, AutoChatPaneState>();

  private touch(agentKey: string, state: AutoChatPaneState): void {
    if (this.entries.has(agentKey)) {
      this.entries.delete(agentKey);
    }
    this.entries.set(agentKey, state);
    while (this.entries.size > MAX_TRACKED_AUTO_CHAT_KEYS) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  private getOrCreateForManualAction(
    agentKey: string,
    pid: number | null,
    sessionKey: string | null,
  ): AutoChatPaneState {
    const existing = this.entries.get(agentKey);
    if (existing) {
      this.touch(agentKey, existing);
      return existing;
    }
    const created: AutoChatPaneState = {
      inBareShell: false,
      bareShellEpoch: 0,
      armedFromBareShell: false,
      launchGeneration: 0,
      currentProgramPid: pid,
      currentSessionKey: sessionKey,
      armedLaunchGeneration: null,
      armedProgramPid: null,
      pendingUnlockFromPid: null,
      pendingUnlockFromSessionKey: null,
      manualTermLock: null,
      autoSwitchedLaunch: null,
      lastDisarmReason: null,
    };
    this.touch(agentKey, created);
    return created;
  }

  getState(agentKey: string): Readonly<AutoChatPaneState> | undefined {
    const cleanKey = agentKey.trim();
    if (!cleanKey) return undefined;
    return this.entries.get(cleanKey);
  }

  reset(): void {
    this.entries.clear();
  }

  /**
   * Records a sticky terminal-view lock for the current agent launch (manual button, `Mod+E`,
   * undo toast, or remote `ui_state` sync to `term`) and disarms any pending auto-switch.
   * Captures both `programPid` and `sessionKey` so a lock set before PID arrives cannot be
   * bypassed by transient `exitedToShell` jitter returning the same session with a newly populated PID.
   */
  recordManualTermLock(
    agentKey: string,
    programPid?: number | null,
    sessionKey?: string | null,
  ): void {
    const cleanKey = agentKey.trim();
    if (!cleanKey) return;
    const pid = normalizeProgramPid(programPid);
    const cleanSessionKey = normalizeSessionKey(sessionKey);
    const entry = this.getOrCreateForManualAction(cleanKey, pid, cleanSessionKey);
    const sameEpochLock =
      entry.manualTermLock && entry.manualTermLock.bareShellEpoch === entry.bareShellEpoch
        ? entry.manualTermLock
        : null;
    const resolvedPid = pid ?? entry.currentProgramPid ?? sameEpochLock?.programPid ?? null;
    const resolvedSessionKey =
      cleanSessionKey ?? entry.currentSessionKey ?? sameEpochLock?.sessionKey ?? null;
    entry.armedFromBareShell = false;
    entry.armedLaunchGeneration = null;
    entry.armedProgramPid = null;
    entry.autoSwitchedLaunch = null;
    entry.pendingUnlockFromPid = null;
    entry.pendingUnlockFromSessionKey = null;
    entry.lastDisarmReason = "manual_term_lock";
    entry.manualTermLock = {
      programPid: resolvedPid,
      sessionKey: resolvedSessionKey,
      bareShellEpoch: entry.bareShellEpoch,
    };
    if (resolvedPid !== null) {
      entry.currentProgramPid = resolvedPid;
    }
    if (resolvedSessionKey !== null) {
      entry.currentSessionKey = resolvedSessionKey;
    }
  }

  /** Disarms any pending auto-switch for `agentKey` without setting a terminal lock. */
  disarm(agentKey: string, reason = "disarmed"): void {
    const cleanKey = agentKey.trim();
    if (!cleanKey) return;
    const entry = this.entries.get(cleanKey);
    if (!entry) return;
    if (reason === "window_blurred" && !entry.armedFromBareShell) {
      return;
    }
    entry.armedFromBareShell = false;
    entry.armedLaunchGeneration = null;
    entry.armedProgramPid = null;
    if (reason !== "window_blurred") {
      entry.autoSwitchedLaunch = null;
    }
    entry.lastDisarmReason = reason;
    this.touch(cleanKey, entry);
  }

  /**
   * Immediately disarms an armed post-launch auto-switch when the user types or pastes in the terminal.
   * Keystrokes while still in the bare shell (e.g. typing `claude` + Enter) never disarm the upcoming launch.
   */
  notifyTerminalUserInput(agentKey: string): boolean {
    const cleanKey = agentKey.trim();
    if (!cleanKey) return false;
    const entry = this.entries.get(cleanKey);
    if (!entry || entry.inBareShell || !entry.armedFromBareShell) {
      return false;
    }
    entry.armedFromBareShell = false;
    entry.armedLaunchGeneration = null;
    entry.armedProgramPid = null;
    entry.lastDisarmReason = "terminal_user_input";
    this.touch(cleanKey, entry);
    return true;
  }

  evaluate(input: AutoChatEvalInput): AutoChatDecision {
    const cleanKey = input.agentKey.trim();
    const windowVisible = isPaneForegroundFocused(input);
    const pid = normalizeProgramPid(input.agent?.programPid);
    const sessionKey = normalizeSessionKey(input.agent?.sessionKey);
    if (!cleanKey || !input.agent) {
      return {
        action: "none",
        reason: "missing_agent",
        armedFromBareShell: false,
        windowVisible,
        programPid: pid,
      };
    }

    const bareShell = isBareShellAgent(input.agent);
    let entry = this.entries.get(cleanKey);

    if (!entry) {
      if (bareShell) {
        entry = {
          inBareShell: true,
          bareShellEpoch: 1,
          armedFromBareShell: false,
          launchGeneration: 0,
          currentProgramPid: null,
          currentSessionKey: null,
          armedLaunchGeneration: null,
          armedProgramPid: null,
          pendingUnlockFromPid: null,
          pendingUnlockFromSessionKey: null,
          manualTermLock: null,
          autoSwitchedLaunch: null,
          lastDisarmReason: null,
        };
        this.touch(cleanKey, entry);
        return {
          action: "none",
          reason: "bare_shell",
          armedFromBareShell: false,
          windowVisible,
          programPid: null,
        };
      }
      // Cold-starting an already-running non-shell agent must NEVER arm auto-switch.
      entry = {
        inBareShell: false,
        bareShellEpoch: 0,
        armedFromBareShell: false,
        launchGeneration: 0,
        currentProgramPid: pid,
        currentSessionKey: sessionKey,
        armedLaunchGeneration: null,
        armedProgramPid: null,
        pendingUnlockFromPid: null,
        pendingUnlockFromSessionKey: null,
        manualTermLock: null,
        autoSwitchedLaunch: null,
        lastDisarmReason: "cold_start_non_shell",
      };
      this.touch(cleanKey, entry);
      return {
        action: "none",
        reason: "cold_start_non_shell",
        armedFromBareShell: false,
        windowVisible,
        programPid: pid,
      };
    }

    this.touch(cleanKey, entry);

    if (bareShell) {
      if (!entry.inBareShell) {
        entry.inBareShell = true;
        entry.bareShellEpoch += 1;
      }
      entry.armedFromBareShell = false;
      entry.armedLaunchGeneration = null;
      entry.armedProgramPid = null;
      entry.autoSwitchedLaunch = null;
      entry.currentProgramPid = null;
      entry.currentSessionKey = null;
      return {
        action: "none",
        reason: "bare_shell",
        armedFromBareShell: false,
        windowVisible,
        programPid: null,
      };
    }

    // Non-shell supported agent snapshot.
    if (pid !== null) {
      entry.currentProgramPid = pid;
    }
    if (sessionKey !== null) {
      entry.currentSessionKey = sessionKey;
    }

    // Adopt PID / sessionKey into an active same-epoch lock if they populate after the lock was created.
    if (entry.manualTermLock && entry.manualTermLock.bareShellEpoch === entry.bareShellEpoch) {
      const nextLockPid = entry.manualTermLock.programPid ?? pid;
      const nextLockSession = entry.manualTermLock.sessionKey ?? sessionKey;
      if (
        nextLockPid !== entry.manualTermLock.programPid ||
        nextLockSession !== entry.manualTermLock.sessionKey
      ) {
        entry.manualTermLock = {
          programPid: nextLockPid,
          sessionKey: nextLockSession,
          bareShellEpoch: entry.manualTermLock.bareShellEpoch,
        };
      }
    }

    // Guard against transient exitedToShell + temporary null-PID / null-sessionKey flicker returning to the same locked launch.
    if (entry.pendingUnlockFromPid !== null && pid !== null) {
      if (pid === entry.pendingUnlockFromPid) {
        entry.manualTermLock = {
          programPid: pid,
          sessionKey: sessionKey ?? entry.pendingUnlockFromSessionKey,
          bareShellEpoch: entry.bareShellEpoch,
        };
        entry.pendingUnlockFromPid = null;
        entry.pendingUnlockFromSessionKey = null;
        entry.armedFromBareShell = false;
        entry.armedLaunchGeneration = null;
        entry.armedProgramPid = null;
        entry.lastDisarmReason = "manual_term_lock_same_pid";
      } else {
        entry.pendingUnlockFromPid = null;
      }
    }
    if (entry.pendingUnlockFromSessionKey !== null && sessionKey !== null) {
      if (sessionKey === entry.pendingUnlockFromSessionKey) {
        entry.manualTermLock = {
          programPid: pid ?? entry.currentProgramPid,
          sessionKey,
          bareShellEpoch: entry.bareShellEpoch,
        };
        entry.pendingUnlockFromPid = null;
        entry.pendingUnlockFromSessionKey = null;
        entry.armedFromBareShell = false;
        entry.armedLaunchGeneration = null;
        entry.armedProgramPid = null;
        entry.lastDisarmReason = "manual_term_lock_same_session";
      } else {
        entry.pendingUnlockFromSessionKey = null;
      }
    }

    // Detect real bare-shell -> supported agent transition.
    if (entry.inBareShell) {
      entry.inBareShell = false;
      entry.launchGeneration += 1;
      entry.autoSwitchedLaunch = null;

      let lockedForThisLaunch = false;
      if (entry.manualTermLock) {
        const returnedToShell = entry.bareShellEpoch > entry.manualTermLock.bareShellEpoch;
        const lockedPid = entry.manualTermLock.programPid;
        const lockedSession = entry.manualTermLock.sessionKey;
        const samePidAsLocked = lockedPid !== null && pid !== null && pid === lockedPid;
        const sameSessionAsLocked =
          lockedSession !== null && sessionKey !== null && sessionKey === lockedSession;
        if (!returnedToShell || samePidAsLocked || sameSessionAsLocked) {
          lockedForThisLaunch = true;
          entry.manualTermLock = {
            programPid: pid ?? lockedPid,
            sessionKey: sessionKey ?? lockedSession,
            bareShellEpoch: entry.bareShellEpoch,
          };
        } else {
          entry.pendingUnlockFromPid = lockedPid !== null && pid === null ? lockedPid : null;
          entry.pendingUnlockFromSessionKey =
            lockedSession !== null && sessionKey === null ? lockedSession : null;
          entry.manualTermLock = null;
        }
      }

      if (
        !lockedForThisLaunch &&
        input.autoSwitchEnabled &&
        input.currentMode === "term" &&
        windowVisible
      ) {
        entry.armedFromBareShell = true;
        entry.armedLaunchGeneration = entry.launchGeneration;
        entry.armedProgramPid = pid;
        entry.lastDisarmReason = null;
      } else {
        entry.armedFromBareShell = false;
        entry.armedLaunchGeneration = null;
        entry.armedProgramPid = null;
        entry.lastDisarmReason = lockedForThisLaunch
          ? "manual_term_lock"
          : !input.autoSwitchEnabled
            ? "disabled"
            : !windowVisible
              ? "window_not_foreground"
              : "already_chat";
      }
    }

    // If an auto-switched launch unexpectedly hits an unbound startup gate, defer back to Terminal.
    if (
      entry.autoSwitchedLaunch !== null &&
      shouldDeferChatToTermForStartupGate(input.agent, true, input.currentMode)
    ) {
      entry.autoSwitchedLaunch = null;
      entry.armedFromBareShell = false;
      entry.armedLaunchGeneration = null;
      entry.armedProgramPid = null;
      entry.lastDisarmReason = "startup_gate_defer";
      return {
        action: "defer_to_term",
        agentKey: cleanKey,
        programPid: pid ?? entry.currentProgramPid,
        harness: input.agent.harness ?? "",
        kind: input.agent.interaction?.kind ?? input.agent.status,
      };
    }

    if (!input.autoSwitchEnabled) {
      entry.armedFromBareShell = false;
      entry.armedLaunchGeneration = null;
      entry.armedProgramPid = null;
      return {
        action: "none",
        reason: "disabled",
        armedFromBareShell: false,
        windowVisible,
        programPid: pid ?? entry.currentProgramPid,
      };
    }

    if (input.currentMode !== "term") {
      entry.armedFromBareShell = false;
      entry.armedLaunchGeneration = null;
      entry.armedProgramPid = null;
      return {
        action: "none",
        reason: "already_chat",
        armedFromBareShell: false,
        windowVisible,
        programPid: pid ?? entry.currentProgramPid,
      };
    }

    if (entry.manualTermLock !== null) {
      entry.armedFromBareShell = false;
      entry.armedLaunchGeneration = null;
      entry.armedProgramPid = null;
      return {
        action: "none",
        reason: "manual_term_lock",
        armedFromBareShell: false,
        windowVisible,
        programPid: pid ?? entry.currentProgramPid,
      };
    }

    if (!entry.armedFromBareShell) {
      return {
        action: "none",
        reason: entry.lastDisarmReason ?? "not_armed_from_bare_shell",
        armedFromBareShell: false,
        windowVisible,
        programPid: pid ?? entry.currentProgramPid,
      };
    }

    if (pid !== null && entry.armedProgramPid === null) {
      entry.armedProgramPid = pid;
    }

    if (!windowVisible) {
      // Disarm immediately if pane/window leaves foreground while armed so returning later never causes a delayed hijack.
      entry.armedFromBareShell = false;
      entry.armedLaunchGeneration = null;
      entry.armedProgramPid = null;
      entry.lastDisarmReason = "window_not_foreground";
      return {
        action: "none",
        reason: "window_not_foreground",
        armedFromBareShell: false,
        windowVisible: false,
        programPid: pid ?? entry.armedProgramPid,
      };
    }

    const ready = isAgentDeterministicallyReadyForAutoChat(input.agent);
    if (!ready) {
      return {
        action: "none",
        reason: "not_deterministically_ready",
        armedFromBareShell: true,
        windowVisible,
        programPid: pid ?? entry.armedProgramPid,
      };
    }

    if (!shouldAutoSwitchShellToChat(false, true, input.autoSwitchEnabled, input.currentMode)) {
      return {
        action: "none",
        reason: "gate_rejected",
        armedFromBareShell: true,
        windowVisible: true,
        programPid: pid ?? entry.armedProgramPid,
      };
    }

    const resolvedPid = pid ?? entry.armedProgramPid;
    entry.armedFromBareShell = false;
    entry.armedLaunchGeneration = null;
    entry.armedProgramPid = null;
    entry.autoSwitchedLaunch = {
      launchGeneration: entry.launchGeneration,
      programPid: resolvedPid,
    };
    entry.lastDisarmReason = "auto_switched";

    return {
      action: "switch_to_chat",
      agentKey: cleanKey,
      programPid: resolvedPid,
      sessionKey,
      armedFromBareShell: true,
      windowVisible: true,
      hasSessionKey: Boolean(sessionKey),
      turn: typeof input.agent.turn === "number" ? input.agent.turn : 0,
      harness: input.agent.harness ?? "",
    };
  }
}

export interface AutoChatSwitchTelemetryPayload extends Record<string, unknown> {
  agentKey: string;
  harness: string;
  programPid: number | null;
  armedFromBareShell: boolean;
  windowVisible: boolean;
  hasSessionKey: boolean;
  turn: number;
}

export function buildAutoChatSwitchTelemetry(
  decision: Extract<AutoChatDecision, { action: "switch_to_chat" }>,
): AutoChatSwitchTelemetryPayload {
  return {
    agentKey: decision.agentKey,
    harness: decision.harness,
    programPid: decision.programPid,
    armedFromBareShell: decision.armedFromBareShell,
    windowVisible: decision.windowVisible,
    hasSessionKey: decision.hasSessionKey,
    turn: decision.turn,
  };
}

export function buildAutoChatDeferTelemetry(
  decision: Extract<AutoChatDecision, { action: "defer_to_term" }>,
): Record<string, unknown> {
  return {
    agentKey: decision.agentKey,
    harness: decision.harness,
    programPid: decision.programPid,
    kind: decision.kind,
  };
}

/**
 * Subscribes to `window` `blur` and `document` `visibilitychange` so an armed auto-ChatUI
 * transition is immediately disarmed the instant the window loses focus or hides.
 */
export function attachAutoChatBlurDisarmListeners(
  agentKey: string,
  controller: AutoChatSwitchController = autoChatSwitchController,
  win: Pick<Window, "addEventListener" | "removeEventListener"> | null =
    typeof window !== "undefined" ? window : null,
  doc: Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener"> | null =
    typeof document !== "undefined" ? document : null,
): () => void {
  const cleanKey = agentKey.trim();
  if (!cleanKey) return () => {};
  const onBlur = () => {
    controller.disarm(cleanKey, "window_blurred");
  };
  const onVisibilityChange = () => {
    if (doc && doc.visibilityState !== "visible") {
      controller.disarm(cleanKey, "window_blurred");
    }
  };
  win?.addEventListener("blur", onBlur);
  doc?.addEventListener("visibilitychange", onVisibilityChange);
  return () => {
    win?.removeEventListener("blur", onBlur);
    doc?.removeEventListener("visibilitychange", onVisibilityChange);
  };
}

export function createAutoChatSwitchController(): AutoChatSwitchController {
  return new AutoChatSwitchController();
}

export const autoChatSwitchController = createAutoChatSwitchController();

export function resetAutoChatSwitchControllerForTest(): void {
  autoChatSwitchController.reset();
}
