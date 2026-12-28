import { setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { canonicalUnifloHarnessId, inferHarnessFromArgv, SHELL_HARNESSES, type Agent } from "@herdr-pocket/protocol";
import { launcherName, matchesPty, returnedShell, waitingForAgent } from "./agentPty.ts";
import { boundedMap } from "./boundedMap.ts";
import { LOADING, QUESTION } from "./firsttask.ts";
import { detectScreenInteraction, endsInPanel, HcAdapter, isInteractiveApprovalOrQuestion, type HcTerminal } from "./hc.ts";
import type { RestartEchoGuard } from "./pasteEnterGuard.ts";
import type { SessionRestorerDeps } from "./sessionRestore.ts";

// Boot budgets are wall-clock ceilings, including slow or unresponsive probes.
const CRASH_DISCOVERY_MS = 3_000;
const READY_MS = 25_000;
const CONFIRM_MS = 6_000;
const SEND_MS = 6_000;
// Check a fast startup twice, then back off during expensive cold starts.
const FIRST_POLL_MS = 350;
const MAX_POLL_MS = 700;
// Only a recent tail can turn an idle record into interrupted work. Bound both query fan-out and page size.
const CRASH_WINDOW_MS = 20 * 60_000;
// Session stores report epoch seconds or milliseconds. Millisecond stamps have 13 digits.
const EPOCH_MS_THRESHOLD = 1_000_000_000_000;
const MS_PER_SECOND = 1_000;
const TAIL_CONCURRENCY = 4;
const TAIL_EVENTS = 24;
const TAIL_LINES = 14; // Match the terminal approval detector's visible tail.
const CONTINUE_PROMPT = "Herdr restarted while you were in the middle of a task, and this conversation was restored. Check what already completed or is still running before redoing anything, then continue the unfinished work until done or genuinely blocked.";

interface TailEvent {
  kind: string;
  ts?: number;
  text?: string;
  session?: string;
  subtype?: string;
  reason?: string;
  partial?: boolean;
  synthetic?: boolean;
}

interface DeliveryGuard {
  restartEcho?: RestartEchoGuard;
  checkInspected: (current: HcTerminal) => void;
  target: HcTerminal;
  checkTarget: () => void;
  verifyForeground: () => Promise<void>;
}

export interface RestartContinueOptions {
  autoContinueEnabled?: () => boolean;
  sendContinuePrompt?: (address: string, text: string, harness: string, guard: DeliveryGuard) => Promise<void>;
  readSessionTailEvents?: (sessionKey: string, limit: number) => Promise<readonly TailEvent[]>;
  /** Shorter deadlines and a virtual clock for recovery simulations. */
  continueReadyTimeoutMs?: number;
  continueConfirmTimeoutMs?: number;
  crashCutTimeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

/** Cancel a whole phase, including its queued work. Late reads cannot start a write. */
async function bounded<T>(stop: AbortSignal, ms: number, run: (signal: AbortSignal) => Promise<T>): Promise<T | undefined> {
  if (stop.aborted || ms <= 0) return;
  const phase = new AbortController();
  const cancel = () => phase.abort();
  stop.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(cancel, ms);
  try {
    const expired = new Promise<undefined>(resolve => phase.signal.addEventListener("abort", () => resolve(undefined), { once: true }));
    return await Promise.race([run(phase.signal), expired]);
  } finally {
    clearTimeout(timer);
    stop.removeEventListener("abort", cancel);
    cancel();
  }
}

export function normalizeTsMs(ts: number | undefined, fallback: number): number {
  if (typeof ts !== "number" || !Number.isFinite(ts) || ts <= 0) return fallback;
  return ts < EPOCH_MS_THRESHOLD ? ts * MS_PER_SECOND : ts;
}

/** Work backwards in event order. A newer completion always seals earlier tool activity. */
function tailCut(events: readonly TailEvent[], key: string, now: number, upperNow = now): "exit" | "open" | undefined {
  // Delayed cleanup may finish after an explicit exit. Only new human input can supersede it.
  const lastInput = events.findLast(e => e.kind === "user_message" && !e.synthetic && (!e.session || e.session === key));
  if (lastInput?.text?.trim() === "/exit") return "exit";
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.session && e.session !== key) continue;
    if (e.kind === "user_message" && e.synthetic) continue;
    const interrupted = e.kind === "turn_aborted" || e.reason === "turn_aborted" || e.subtype === "turn_aborted" ||
      (e.kind === "turn_end" && /^(?:aborted|interrupted)$/i.test(e.reason ?? "")) ||
      ((e.kind === "system" || e.kind === "assistant_message") && /^\s*(?:[■•]\s*)?Conversation interrupted\b/i.test(e.text ?? ""));
    if (!interrupted && (e.kind === "turn_end" || (e.kind === "assistant_message" && !e.partial))) return;
    if (!interrupted && !["user_message", "tool_call", "tool_result", "thinking", "reasoning"].includes(e.kind)) continue;
    const ts = normalizeTsMs(e.ts, NaN);
    return ts <= upperNow && now - ts <= CRASH_WINDOW_MS ? "open" : undefined;
  }
}

/** Probe only previously tracked identities. The list and the tail pool share a single boot budget. */
export async function adoptCrashCuts(
  deps: SessionRestorerDeps, keys: ReadonlySet<string>, now: number, stop: AbortSignal, listLimit: number,
): Promise<{ found: Set<string>; exited: Set<string> }> {
  const found = new Set<string>();
  const exited = new Set<string>();
  if (!keys.size || deps.unifloReady?.() === false) return { found, exited };
  const excluded = new Set<string>();
  const limit = Math.min(CRASH_DISCOVERY_MS, deps.crashCutTimeoutMs ?? CRASH_DISCOVERY_MS);
  await bounded(stop, limit, async signal => {
    const statuses = async () => {
      try {
        const rows = await deps.listRecentUnifloSessions?.(listLimit);
        if (signal.aborted) return;
        for (const row of rows ?? []) {
          if (!keys.has(row.key)) continue;
          if (row.parent) excluded.add(row.key);
          else if (row.status === "working" || String(row.status) === "work") found.add(row.key);
        }
      } catch { /* A failed list must not discard independent tail evidence. */ }
    };
    await Promise.all([statuses(), boundedMap([...keys], TAIL_CONCURRENCY, async key => {
      if (signal.aborted || !deps.readSessionTailEvents) return;
      try {
        const tail = await deps.readSessionTailEvents(key, TAIL_EVENTS);
        if (signal.aborted) return;
        const evalNow = Math.max(now, deps.now ? deps.now() : Date.now());
        const result = tailCut(tail, key, now, evalNow);
        if (result === "exit") exited.add(key);
        if (result === "open") found.add(key);
      } catch { /* Unavailable transcripts are not evidence of interruption. */ }
    })]);
  });
  for (const key of excluded) found.delete(key);
  for (const key of exited) found.delete(key);
  return { found, exited };
}

export interface WakeLaunch {
  address: string;
  harness: string;
  initial?: HcTerminal;
  turn: number;
  active: () => boolean;
  matchesSession: (term: HcTerminal, agent?: Agent) => boolean | undefined;
  pendingInput: (screen: string) => boolean;
}

export interface ContinueLaunch extends WakeLaunch {
  /** Synchronous durable claim. Any rejection must veto the paste. */
  claim: (pid: number) => "already_sent" | "persistence_failed" | undefined;
}

// The local screen renderer emits reset, optional bold, then dim before any colors.
// A 2 embedded in an RGB triplet or a palette index is not evidence of a placeholder.
const DIM_HINT = /\x1b\[(?:0;)?(?:1;)?2(?:;[\d;]+)?m\s*[›»❯>]?\s*Ask /i;

function visibleTail(screen: string, harness: string): string {
  return screen.trimEnd().split(/\r?\n/).slice(-TAIL_LINES).map(raw => {
    const line = stripVTControlCharacters(raw).trim();
    if (EDITOR_MARK.test(line) && DIM_HINT.test(raw)) {
      const hint = line.slice(1).trim().toLowerCase();
      if (hint === `ask ${harness.toLowerCase()} to do anything` || hint === "ask a follow-up question") return line[0];
    }
    return line;
  }).join("\n").trim();
}

function veto(screen: string): string | undefined {
  if (QUESTION.test(screen) || isInteractiveApprovalOrQuestion(screen) || detectScreenInteraction(screen) || endsInPanel(screen) ||
    /\b(?:permission (?:request|required)|approval required|press enter to (?:confirm|approve)|trust (?:this |the )?project)\b|需要授权|审批确认/i.test(screen)) return "interaction";
  if (/\besc\s+(?:to\s+)?(?:interrupt|cancel)\b|\bctx\s*·\s*working\b|按\s*esc\s*中断/i.test(screen)) return "already_running";
}

const EDITOR_MARK = /^[›»❯>▌]/u;
const EDITOR_BORDER = /^[╰└]?[─━═┄┈-]+[╯┘]?$/u;
const EDITOR_FOOTER = /^(?:\? for shortcuts|← for agents|shift\+tab|\d+% context left\b)/i;
const MODEL_HEADER = /^(?:gpt[-\d]|o\d\b|codex[-\d]|claude[-\d]|gemini[-\d])[^·]*$/i;
const LOCATION_OR_USAGE = /^(?:(?:~|\.{1,2})(?:[\\/]|$)|[a-z]:[\\/]|\/|\d+%(?:\s+(?:left|context left))?$)/i;

/** A status line in a narrow pane can wrap on either side of the separator. A
 * middle dot alone (even several) is not proof that a draft is terminal chrome. */
function modelFooter(row: string): boolean {
  const [model, ...fields] = row.split(/\s+·\s+/);
  return !!model && MODEL_HEADER.test(model) && fields.some(field => LOCATION_OR_USAGE.test(field));
}

/** A blank separator before a contiguous footer must not hide text on the draft side. */
function editorRows(screen: string): string[] {
  const lines = screen.split("\n").map(line => /^│.*│$/u.test(line) ? line.slice(1, -1).trim() : line);
  const index = lines.findLastIndex(line => EDITOR_MARK.test(line));
  if (index < 0) return [];
  let end = lines.findIndex((line, i) => i > index && EDITOR_BORDER.test(line));
  if (end < 0) {
    end = lines.length;
    while (end > index + 1) {
      const bottom = lines[end - 1]!;
      if (EDITOR_FOOTER.test(bottom) || modelFooter(bottom)) { end--; continue; }
      const prev = lines[end - 2]!;
      if (end > index + 2 && (prev.endsWith(" ·") || bottom.startsWith("· ")) && modelFooter(prev + " " + bottom)) {
        end -= 2;
        continue;
      }
      break;
    }
    while (end > index + 1 && !lines[end - 1]) end--;
  }
  return lines.slice(index, end);
}

/** Require a positive empty editor. Never treat the last status/footer row as proof that the draft is empty. */
function composer(screen: string, launch: WakeLaunch): "empty" | "pending_input" | "waiting" {
  const rows = editorRows(screen);
  if (!rows.length) return launch.pendingInput(screen) ? "pending_input" : "waiting";
  return rows.length === 1 && rows[0]!.length === 1 && !launch.pendingInput(rows[0]!) ? "empty" : "pending_input";
}

/** Between paste and Enter the editor may echo the wrapped prompt. Reject unrelated edits and partial echoes. */
function isPromptEcho(screen: string, text = CONTINUE_PROMPT): boolean {
  const draft = editorRows(screen).join("").slice(1);
  return draft.replace(/\s/g, "") === text.replace(/\s/g, "");
}

type Probe = { state: "waiting" | "already_running" | "changed" | "interaction" } | { state: "idle"; target: HcTerminal };

/** Pin the PTY at launch and the first real child before reading its screen. Never follow a replacement. */
function targetProbe(deps: SessionRestorerDeps, launch: WakeLaunch, checkTurn = true): () => Probe {
  const expected = canonicalUnifloHarnessId(launch.harness) ?? launch.harness.toLowerCase();
  let previous = launch.initial;
  const first = previous?.foreground;
  let child = first?.pid && first.pid !== previous?.pid &&
    inferHarnessFromArgv(first.argv) === expected ? first.pid : undefined;
  return () => {
    if (!launch.active()) return { state: "changed" };
    const t = deps.getTerminals().get(launch.address);
    if (!t) return { state: child ? "changed" : "waiting" };
    if (t.state === "finished" || t.address !== launch.address || !matchesPty(t, previous, expected)) return { state: "changed" };
    previous = { ...t };
    const fg = t.foreground;
    if (child && child !== fg?.pid) return { state: "changed" };
    const executable = launcherName(fg?.argv?.[0] ?? "").toLowerCase().replace(/^-+/, "");
    if (!t.pid || !fg?.pid || fg.pid === t.pid || !executable || SHELL_HARNESSES.has(executable) || returnedShell(t) || waitingForAgent(t)) {
      return { state: child ? "changed" : "waiting" };
    }
    if (t.pid < 0 || fg.pid < 0 || !Number.isSafeInteger(t.pid) || !Number.isSafeInteger(fg.pid)) return { state: "changed" };
    const harness = inferHarnessFromArgv(fg.argv) ?? canonicalUnifloHarnessId(executable) ?? executable;
    if (harness !== expected) return { state: "changed" };
    child = fg.pid;
    const agent = deps.collectAgents().find(a => a.source === "hc" && a.localId === t.address);
    const matched = launch.matchesSession(t, agent);
    if (agent?.isShell || agent?.exitedToShell || (agent?.programPid && agent.programPid !== child) ||
        (agent && (canonicalUnifloHarnessId(agent.harness) ?? agent.harness.toLowerCase()) !== expected) ||
        matched === false) return { state: "changed" };
    if (HcAdapter.status(t) === "working" || agent?.status === "working" ||
        (checkTurn && Math.max(t.turn ?? 0, agent?.turn ?? 0) > launch.turn)) {
      return { state: "already_running" };
    }
    if (HcAdapter.status(t) === "blocked" || t.status?.state === "attention" ||
        agent?.status === "blocked" || agent?.statusKind || agent?.interaction || agent?.subscreen) {
      return { state: "interaction" };
    }
    if (!matched) return { state: "waiting" };
    return { state: "idle", target: { ...t, foreground: { ...fg, argv: fg.argv?.slice() } } };
  };
}

interface Ready { target: HcTerminal; screen: string }

/** Readiness and post-send confirmation have separate deadlines. Neither may trigger a retry of a write. */
async function waitForAgentReady(
  deps: SessionRestorerDeps, launch: WakeLaunch, probe: () => Probe, stop: AbortSignal, confirming = false,
): Promise<Ready | string> {
  const budget = confirming ? Math.min(CONFIRM_MS, deps.continueConfirmTimeoutMs ?? CONFIRM_MS)
    : Math.min(READY_MS, deps.continueReadyTimeoutMs ?? READY_MS);
  const now = deps.now ?? Date.now;
  const deadline = now() + budget;
  const result = await bounded(stop, budget, async signal => {
    let last = "";
    let interval = FIRST_POLL_MS;
    while (!signal.aborted && now() < deadline && launch.active()) {
      await deps.refreshLiveTerminals();
      if (signal.aborted || now() >= deadline) break;
      const current = probe();
      if (current.state !== "idle" && current.state !== "waiting") return current.state;
      if (current.state === "waiting") last = "";
      if (!confirming && current.state === "idle") {
        const screen = visibleTail(await deps.snapshotTerminalTail(launch.address, 0), launch.harness);
        if (signal.aborted || now() >= deadline) break;
        const checked = probe();
        if (checked.state !== "idle") return checked.state;
        const blocked = veto(screen);
        if (blocked) return blocked;
        const editor = composer(screen, launch);
        if (editor === "pending_input") return editor;
        if (editor === "empty" && !LOADING.test(screen)) {
          if (screen && last === screen) return { target: checked.target, screen };
          last = screen;
        } else last = "";
      }
      const ms = Math.min(interval, deadline - now());
      if (ms <= 0) break;
      if (deps.sleep) await deps.sleep(ms);
      else await delay(ms, undefined, { signal });
      interval = MAX_POLL_MS;
    }
    return "timeout";
  });
  return result ?? "timeout";
}

/** A user wake shares boot readiness checks but never sends a synthetic continuation. */
export async function waitForWakeReady(deps: SessionRestorerDeps, launch: WakeLaunch, stop: AbortSignal): Promise<HcTerminal> {
  // A restored historical turn count vetoes synthetic continuation, not an explicit new user request.
  const probe = targetProbe(deps, launch, false);
  const result = await waitForAgentReady(deps, launch, probe, stop);
  if (typeof result === "string" || probe().state !== "idle") {
    throw new Error("会话尚未就绪或需要你确认，请检查终端后重试");
  }
  return result.target;
}

/** Recheck the actual editor before the paste and again before submitting it. */
export function wakeEditorReady(raw: string, harness: string, pasted?: string): boolean {
  const screen = visibleTail(raw, harness);
  if (!screen || veto(screen)) return false;
  if (pasted && isPromptEcho(screen, pasted)) return true;
  const rows = editorRows(screen);
  return !LOADING.test(screen) && rows.length === 1 && rows[0]!.length === 1;
}

export async function continueAfterLaunch(deps: SessionRestorerDeps, launch: ContinueLaunch, stop: AbortSignal): Promise<void> {
  const send = deps.sendContinuePrompt;
  if (!send || !launch.active()) return;
  const details = { address: launch.address, harness: launch.harness };
  const withheld = (reason: string) => deps.log("info", "continueWithheld", { ...details, reason });
  if (launch.initial && (HcAdapter.status(launch.initial) === "working" || (launch.initial.turn ?? 0) > launch.turn)) {
    return withheld("already_running");
  }
  const probe = targetProbe(deps, launch);
  let claimed = false;
  try {
    const ready = await waitForAgentReady(deps, launch, probe, stop);
    if (typeof ready === "string") return withheld(ready);
    const check = probe();
    if (check.state !== "idle") return withheld(check.state);
    const rejected = launch.claim(ready.target.pid!);
    if (rejected) return withheld(rejected);
    claimed = true;
    const sent = await bounded(stop, SEND_MS, async signal => {
      let verifiedWrites = 0;
      const checkTarget = () => {
        if (signal.aborted || probe().state !== "idle") throw Error("target changed");
      };
      // terminal.get can lead the subscribed snapshot. A newer turn, modal
      // or different session there is a veto, even with an unchanged child PID.
      const checkInspected = (current: HcTerminal) => {
        if (["blocked", "working"].includes(HcAdapter.status(current)) || current.status?.state === "attention" ||
            (current.turn ?? 0) > launch.turn || launch.matchesSession(current) === false) throw Error("target changed");
      };
      const read = async () => {
        const screen = visibleTail(await deps.snapshotTerminalTail(launch.address, 0), launch.harness);
        checkTarget();
        return screen;
      };
      const codex = canonicalUnifloHarnessId(launch.harness) === "codex";
      const owns = (screen: string) => {
        if (!screen || veto(screen) || !verifiedWrites) return false;
        if (isPromptEcho(screen)) return true;
        // This length-only display is usable solely inside this one claimed,
        // previously empty composer. Never accept it on wake, or before paste.
        const rows = editorRows(screen);
        const echo = rows.join("").slice(1).replace(/\s/g, "");
        return codex && echo === "[PastedContent" + CONTINUE_PROMPT.length + "chars]";
      };
      const verifyForeground = async () => {
        const text = await read();
        // The first Enter can race a repaint. Every retry needs a positive
        // owned draft again, after the input pipe is ready, not just an idle TUI.
        if (!(verifiedWrites < 2 && text === ready.screen) && !owns(text)) {
          withheld(veto(text) ?? "prompt_changed");
          throw Error("prompt changed");
        }
        verifiedWrites++;
      };
      await send(launch.address, CONTINUE_PROMPT, launch.harness, {
        target: ready.target, checkTarget, checkInspected, verifyForeground,
        ...(codex ? { restartEcho: { read, owns, sleep: deps.sleep } } : {}),
      });
      return true;
    });
    if (sent && await waitForAgentReady(deps, launch, probe, stop, true) === "already_running") {
      deps.log("info", "auto-continued", details);
      return;
    }
  } catch {
    if (!claimed) return withheld("probe_failed");
  }
  deps.log("warn", "auto-continue-unconfirmed", details);
}
