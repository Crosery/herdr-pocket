import {
  classifySlashAction,
  isCommandErrorOutput,
  isDismissedCommandOutput,
  type Agent,
  type SlashCommandEffect,
} from "@herdr-pocket/protocol";
import { endsInPanel, isInteractiveApprovalOrQuestion } from "./hc.ts";

export type SlashTerminalClass = "viewer" | "interactive" | "normal";

export interface SlashCaptureResult {
  command: string;
  output?: string;
  isError?: boolean;
  panelState?: "none" | "closed" | "interactive_open";
}

export interface SlashExecutionResult {
  commandCapture?: SlashCaptureResult;
  commandEffect?: SlashCommandEffect;
}

export interface SlashCaptureOptions {
  /** Keep interactive pickers open instead of dismissing them with Esc (true in `executeSlashCommand`). */
  keepInteractivePickersOpen?: boolean;
  /** Whether screen snapshots/polling should run (true for idle `hc`, false for `herdr`). */
  captureScreen?: boolean;
  /** Previous bound session key before sending the command, carried onto lifecycle effects. */
  prevSessionKey?: string;
  /** Clear stale unsubmitted terminal prompt line (Ctrl+E Ctrl+U) before typing idle slash command. */
  clearPrompt?: boolean;
  /** Override base polling delays (ms) for deterministic fast tests. */
  pollDelaysMs?: readonly number[];
  /** Override extended loading-state polling delays (ms) for deterministic fast tests. */
  loadingPollDelaysMs?: readonly number[];
}

const ANSI_STRIP_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]/g;
const BOX_BORDER_ONLY_RE = /^[╭╮╰╯┌┐└┘├┤┬┴┼─━═┄┈│┃\s]+$/;
const MODAL_FOOTER_HINT_RE =
  /^(?:press\s+)?(?:esc(?:ape)?\b[^\n]{0,40}(?:close|cancel|dismiss|exit|back|return)|[↑↓←→].*\besc\b|use\s+↑\/↓|\?\s+for\s+shortcuts|按\s*esc\s*(?:返回|关闭|取消|退出))/i;
const LOADING_INDICATOR_RE = /\b(?:loading|fetching|refreshing|checking|connecting)\b|正在(?:加载|获取|拉取|检查)/i;
const MODEL_ARG_CMD_RE = /^\/(?:model|models|switch|effort|thinking|reasoning|reasoning-effort|think-tokens)\s+\S/i;

const DEFAULT_BASE_POLL_DELAYS_MS: readonly number[] = [180, 220, 300, 420, 550];
const DEFAULT_LOADING_POLL_DELAYS_MS: readonly number[] = [400, 500, 600, 650, 700];
const DEFAULT_MODE_POLL_DELAYS_MS: readonly number[] = [160, 240, 320];

/** Classifies a chat-sent slash command via protocol SSOT by whether it renders a read-only viewer, interactive picker, or normal turn. */
export function classifySlashCommand(harness: string, rawText: string): SlashTerminalClass {
  const parsed = classifySlashAction(rawText, harness, { hasThinkingLevels: false });
  if (!parsed) return "normal";
  if (parsed.actionKind === "model_switch") return "normal";
  if (parsed.actionKind === "viewer" || parsed.command === "/usage" || parsed.command === "/usage-limits") {
    return "viewer";
  }
  if (
    parsed.actionKind === "interactive_picker" ||
    (parsed.actionKind === "local_ui" &&
      (parsed.command === "/model" || parsed.command === "/models" || parsed.command === "/switch"))
  ) {
    return "interactive";
  }
  return "normal";
}

function stripBoxDecorations(line: string): string {
  const clean = line.replace(ANSI_STRIP_RE, "").replace(/\r/g, "");
  if (BOX_BORDER_ONLY_RE.test(clean)) return "";
  return clean.replace(/^\s*[│┃]\s?/, "").replace(/\s?[│┃]\s*$/, "").trimEnd();
}

/** Extracts newly visible TUI output/dialog lines produced after sending a slash command. */
export function diffTerminalCommandOutput(beforeRaw: string, afterRaw: string, commandText: string): string {
  const toCleanLines = (raw: string) =>
    raw
      .replace(/\r\n?/g, "\n")
      .split("\n")
      .map(stripBoxDecorations)
      .filter((l) => l.trim().length > 0);

  const beforeLines = toCleanLines(beforeRaw);
  const afterLines = toCleanLines(afterRaw);
  const beforeCounts = new Map<string, number>();
  for (const l of beforeLines) beforeCounts.set(l, (beforeCounts.get(l) ?? 0) + 1);

  const cmdNorm = commandText.trim();
  const cmdBase = cmdNorm.split(/\s+/)[0] ?? cmdNorm;
  const diff: string[] = [];
  for (const l of afterLines) {
    const trimmed = l.trim();
    const c = beforeCounts.get(l) ?? 0;
    if (c > 0) {
      beforeCounts.set(l, c - 1);
      continue;
    }
    if (!trimmed) continue;
    if (trimmed === cmdNorm || trimmed === cmdBase || trimmed === `❯ ${cmdNorm}` || trimmed === `> ${cmdNorm}`) {
      continue;
    }
    if (MODAL_FOOTER_HINT_RE.test(trimmed)) continue;
    if (/^[❯›>]\s*$/.test(trimmed)) continue;
    diff.push(l);
  }
  return diff.join("\n").trim().slice(0, 6000);
}

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function isLoadingScreen(before: string, snap: string, text: string): boolean {
  if (!snap || snap === before) return true;
  const diff = diffTerminalCommandOutput(before, snap, text);
  if (!diff) return LOADING_INDICATOR_RE.test(snap);
  const nonEmpty = diff.split("\n").filter((l) => l.trim().length > 0);
  return nonEmpty.length <= 3 && LOADING_INDICATOR_RE.test(diff);
}

export interface TerminalCaptureTransport {
  snapshotText?: (localId: string, lines?: number) => Promise<string>;
  send: (localId: string, text: string, enter?: boolean, opts?: { clearPrompt?: boolean }) => Promise<void>;
  keys: (localId: string, keys: string[]) => Promise<void>;
  dismissSubscreens?: (localId: string) => Promise<"viewer" | "pager" | "none" | "blocked">;
}

async function pollScreenAfterSend(
  snapshotText: (localId: string, lines?: number) => Promise<string>,
  localId: string,
  before: string,
  text: string,
  baseDelays: readonly number[],
  loadingDelays: readonly number[],
): Promise<string> {
  let after = before;
  let last = "";
  let settled = false;
  for (const delay of baseDelays) {
    await wait(delay);
    const snap = await snapshotText(localId, 60).catch(() => "");
    if (snap && snap !== before) {
      after = snap;
      const loading = isLoadingScreen(before, snap, text);
      if (snap === last && !loading) {
        settled = true;
        break;
      }
      last = snap;
    }
  }
  if (!settled && loadingDelays.length > 0 && isLoadingScreen(before, after, text)) {
    for (const delay of loadingDelays) {
      await wait(delay);
      const snap = await snapshotText(localId, 60).catch(() => "");
      if (snap && snap !== before) {
        after = snap;
        const loading = isLoadingScreen(before, snap, text);
        if (!loading && snap === last) break;
        last = snap;
      }
    }
  }
  return after;
}

/**
 * Executes a slash command via `@herdr-pocket/protocol`'s `classifySlashAction` SSOT for both `hc` and `herdr` agents.
 * - Keeps interactive pickers open (`panelState: "interactive_open"`, zero Esc).
 * - Honors `dismissSubscreens` `"none"` (approval Hard Veto) and `"blocked"` (Esc-Esc safety guard) without raw Esc fallback.
 * - Extends polling while loading screens are active (up to ~4.5s total with early settle).
 * - Emits structured `commandEffect` for session reset, compaction, switching, mode toggles, pickers, and exit commands.
 */
export async function executeSlashCommand(
  transport: TerminalCaptureTransport,
  localId: string,
  agent: Pick<Agent, "harness" | "isShell">,
  text: string,
  opts: SlashCaptureOptions = {},
): Promise<SlashExecutionResult> {
  const sendCmd = () =>
    opts.clearPrompt
      ? transport.send(localId, text, true, { clearPrompt: true })
      : transport.send(localId, text, true);

  if (agent.isShell) {
    await transport.send(localId, text, true);
    return {};
  }

  const trimmed = text.trim();
  const parsed = classifySlashAction(trimmed, agent.harness, { hasThinkingLevels: false });
  const kind = classifySlashCommand(agent.harness, trimmed);
  const isModelArgCmd = parsed?.actionKind === "model_switch" || MODEL_ARG_CMD_RE.test(trimmed);
  const keepInteractiveOpen = opts.keepInteractivePickersOpen ?? true;
  const canCapture = (opts.captureScreen ?? Boolean(transport.snapshotText)) && Boolean(transport.snapshotText);
  const baseDelays = opts.pollDelaysMs ?? DEFAULT_BASE_POLL_DELAYS_MS;
  const loadingDelays = opts.loadingPollDelaysMs ?? DEFAULT_LOADING_POLL_DELAYS_MS;

  // 1. Session lifecycle & mode commands emit structured `commandEffect` on both `hc` and `herdr`.
  if (parsed?.actionKind === "session_reset") {
    await sendCmd();
    return {
      commandEffect: {
        kind: "session_cleared",
        command: parsed.raw,
        boundaryTs: Date.now(),
        ...(opts.prevSessionKey ? { prevSessionKey: opts.prevSessionKey } : {}),
        nextSessionKey: null,
        notice: "已开启新对话",
      },
    };
  }
  if (parsed?.actionKind === "session_compact") {
    await sendCmd();
    return {
      commandEffect: {
        kind: "session_compacted",
        command: parsed.raw,
        boundaryTs: Date.now(),
        ...(opts.prevSessionKey ? { prevSessionKey: opts.prevSessionKey } : {}),
        notice: "正在压缩上下文",
      },
    };
  }
  if (parsed?.actionKind === "session_switch") {
    await sendCmd();
    return {
      commandEffect: {
        kind: "session_switched",
        command: parsed.raw,
        boundaryTs: Date.now(),
        ...(opts.prevSessionKey ? { prevSessionKey: opts.prevSessionKey } : {}),
        notice: `已执行 ${parsed.command}`,
      },
    };
  }
  if (parsed?.actionKind === "lifecycle_exit") {
    await sendCmd();
    return {
      commandEffect: {
        kind: "exited",
        command: parsed.raw,
        boundaryTs: Date.now(),
        ...(opts.prevSessionKey ? { prevSessionKey: opts.prevSessionKey } : {}),
        notice: `已执行 ${parsed.command}`,
      },
    };
  }
  if (parsed?.actionKind === "mode_toggle") {
    if (!canCapture) {
      await sendCmd();
      return {
        commandEffect: {
          kind: "mode_toggled",
          command: parsed.raw,
          boundaryTs: Date.now(),
          notice: `已切换 ${parsed.command}`,
        },
      };
    }
    const before = await transport.snapshotText!(localId, 60).catch(() => "");
    await sendCmd();
    const after = await pollScreenAfterSend(
      transport.snapshotText!,
      localId,
      before,
      trimmed,
      opts.pollDelaysMs ?? DEFAULT_MODE_POLL_DELAYS_MS,
      [],
    );
    const output = diffTerminalCommandOutput(before, after, trimmed);
    const isPanel = endsInPanel(after);
    const cleanOut = output && !isDismissedCommandOutput(output) ? output : undefined;
    if (isPanel) {
      return {
        commandCapture: {
          command: trimmed,
          ...(cleanOut ? { output: cleanOut, isError: isCommandErrorOutput(cleanOut) } : {}),
          panelState: "interactive_open",
        },
        commandEffect: {
          kind: "interactive_open",
          command: parsed.raw,
          boundaryTs: Date.now(),
          notice: `已在终端打开 ${parsed.command} 面板`,
        },
      };
    }
    return {
      ...(cleanOut && isCommandErrorOutput(cleanOut)
        ? { commandCapture: { command: trimmed, output: cleanOut, isError: true, panelState: "none" } }
        : {}),
      commandEffect: {
        kind: "mode_toggled",
        command: parsed.raw,
        boundaryTs: Date.now(),
        notice: cleanOut ?? `已切换 ${parsed.command}`,
      },
    };
  }

  // 2. Normal prompt-turn commands (custom skills, /init, Claude /review, prose): send directly.
  if (kind === "normal" && !isModelArgCmd) {
    await sendCmd();
    return {};
  }

  // 3. Non-capture transports (e.g. `herdr`): interactive pickers still report `interactive_open`.
  if (!canCapture) {
    await sendCmd();
    if (kind === "interactive" && keepInteractiveOpen) {
      const cmdLabel = parsed?.command ?? trimmed;
      return {
        commandCapture: { command: trimmed, panelState: "interactive_open" },
        commandEffect: {
          kind: "interactive_open",
          command: parsed?.raw ?? trimmed,
          boundaryTs: Date.now(),
          notice: `已在终端打开 ${cmdLabel} 面板`,
        },
      };
    }
    return {};
  }

  // 4. Screen-capture path (`hc` idle): snapshot -> send -> poll (extending while loading).
  const before = await transport.snapshotText!(localId, 60).catch(() => "");
  await sendCmd();
  const after = await pollScreenAfterSend(transport.snapshotText!, localId, before, trimmed, baseDelays, loadingDelays);

  const isPanel = endsInPanel(after);
  const output = diffTerminalCommandOutput(before, after, trimmed);
  const closeViewer = async (): Promise<"closed" | "vetoed"> => {
    if (transport.dismissSubscreens) {
      const closed = await transport.dismissSubscreens(localId).catch(() => "blocked" as const);
      if (closed === "viewer" || closed === "pager") return "closed";
      // EB-16: NEVER override dismissSubscreens "none" (approval Hard Veto) or "blocked"
      // (Esc-Esc safety guard) by injecting a raw Esc key.
      return "vetoed";
    }
    await transport.keys(localId, ["esc"]).catch(() => undefined);
    return "closed";
  };

  if (isModelArgCmd) {
    let closeStatus: "closed" | "vetoed" = "closed";
    if (isPanel) {
      closeStatus = await closeViewer();
    }
    if (isCommandErrorOutput(output)) {
      return {
        commandCapture: {
          command: trimmed,
          output,
          isError: true,
          panelState: isPanel ? (closeStatus === "closed" ? "closed" : "interactive_open") : "none",
        },
      };
    }
    return {};
  }

  // Interactive pickers (/resume, /rewind, /mcp, /permissions, /memory, /config, Codex /review, etc.)
  // MUST NOT be killed with Esc when `keepInteractiveOpen` is active.
  if (kind === "interactive" && keepInteractiveOpen) {
    const cleanOut = output && !isDismissedCommandOutput(output) ? output : undefined;
    const cmdLabel = parsed?.command ?? trimmed;
    return {
      commandCapture: {
        command: trimmed,
        ...(cleanOut ? { output: cleanOut, isError: isCommandErrorOutput(cleanOut) } : {}),
        panelState: "interactive_open",
      },
      commandEffect: {
        kind: "interactive_open",
        command: parsed?.raw ?? trimmed,
        boundaryTs: Date.now(),
        notice: `已在终端打开 ${cmdLabel} 面板`,
      },
    };
  }

  let panelState: SlashCaptureResult["panelState"] = "none";
  if (isPanel) {
    if (!isInteractiveApprovalOrQuestion(after)) {
      const closeStatus = await closeViewer();
      panelState = closeStatus === "closed" ? "closed" : "interactive_open";
    } else {
      panelState = "interactive_open";
    }
  }

  if (!output || isDismissedCommandOutput(output)) {
    return panelState === "interactive_open" ? { commandCapture: { command: trimmed, panelState } } : {};
  }
  return {
    commandCapture: {
      command: trimmed,
      output,
      isError: isCommandErrorOutput(output),
      panelState,
    },
  };
}

/**
 * Legacy helper sending a slash command to an idle `hc` terminal and returning captured screen output.
 * Production callers (`host.ts`) should prefer `executeSlashCommand()` for full `commandEffect` and
 * interactive-picker preservation.
 */
export async function sendAndCaptureSlashCommand(
  transport: TerminalCaptureTransport,
  localId: string,
  agent: Pick<Agent, "harness" | "isShell">,
  text: string,
  opts?: SlashCaptureOptions,
): Promise<SlashCaptureResult | undefined> {
  const res = await executeSlashCommand(transport, localId, agent, text, {
    keepInteractivePickersOpen: opts?.keepInteractivePickersOpen ?? false,
    ...opts,
  });
  return res.commandCapture;
}
