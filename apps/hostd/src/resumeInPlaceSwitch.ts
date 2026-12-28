import { setTimeout as sleep } from "node:timers/promises";
import {
  canonicalUnifloHarnessId, isModelSelectionCurrent,
  parseTerminalModelAndThinking, sameModelId, type Agent,
} from "@herdr-pocket/protocol";
import { idleComposerText } from "./agyIdleComposer.ts";
import { assertCodexComposer } from "./codexEffort.ts";
import { HcAdapter, detectScreenInteraction, endsInPanel, isInteractiveApprovalOrQuestion, type HcTerminal } from "./hc.ts";
import type { ScreenSnapshot } from "./hcscreen.ts";
import { guardAgentPaste, type AgentPasteOptions } from "./hcWriteGuard.ts";
import { checkIdleTurn } from "./modelCommandTransaction.ts";
import { checkModelComposer } from "./modelComposer.ts";
import { samePane, type ModelHandoffs } from "./modelHandoffs.ts";
import { pickerRows } from "./modelPicker.ts";
import { checkResumeArchive, planResumeSwitch, sameWorkingDirectory, type ResumeModelPlan, type SelectionRequest } from "./resumeModelPlan.ts";
import { formatInPlaceResumeCommand, isActualBareShell, parseShellPromptLine } from "./sessionRestore.ts";
import type { UnifloAdapter } from "./uniflo.ts";

// The clients allow 30s for agent.setModel. Reserve the last 6s for the
// status/receipt path, including the optional local control socket exchange.
const SWITCH_BUDGET_MS = 24_000;
const REPAINT_MS = 120; // same cadence as the initial post-switch readback
const EXIT_BUDGET_MS = 6_000; // do not spend the entire request waiting for a reluctant TUI
const OWNER_CHANGED = "终端或前台进程已更换，已停止续接";
const INVALID_DRAFT = "请先处理终端草稿或等待空闲，再切换模型";

export interface ResumeServices {
  hc: HcAdapter;
  archive: Pick<UnifloAdapter, "getSessionMeta" | "resume">;
  installed: () => Promise<string[]>;
  modelHandoffs: ModelHandoffs;
  liveHint: () => string | undefined;
  checkTarget: () => void;
  active: () => Agent;
  publish: () => void;
  ensureRunning: () => void;
  wrap: (command: string, shell: string, term: HcTerminal) => string;
}

function reaped(pid: number) {
  try { process.kill(pid, 0); return false; }
  catch (e) { return (e as NodeJS.ErrnoException)?.code === "ESRCH"; }
}

function isGate(screen: string, harness: string) {
  return !screen.trim() || isInteractiveApprovalOrQuestion(screen) || endsInPanel(screen) ||
    detectScreenInteraction(screen, { harness }) || pickerRows(screen, "model").length || pickerRows(screen, "effort").length ||
    /\besc\s+(?:to\s+)?(?:interrupt|cancel)\b|\bctx\s*·\s*working\b/i.test(screen.split("\n").slice(-6).join("\n"));
}

function checkEditor(frame: ScreenSnapshot | null, harness: string) {
  if (!frame || isGate(frame.text, harness)) throw new Error(INVALID_DRAFT);
  if (harness === "codex") return assertCodexComposer(frame).footer;
  checkModelComposer(idleComposerText(harness, frame), harness);
  const lines = frame.text.trimEnd().split(/\r?\n/);
  const index = lines.findLastIndex(line => /^[│┃║\s]*[›»❯>❱➜]/u.test(line));
  if (index < 0 || (frame.cursor?.visible && frame.cursor.y !== index)) throw new Error(INVALID_DRAFT);
  return parseTerminalModelAndThinking(harness, lines.slice(index + 1).join("\n"));
}

/** Require the foreground shell's own visible prompt, not a blank screen
 * during teardown. Keep the exact left prompt to validate a wrapped command. */
export function resumePrompt(frame: ScreenSnapshot | null) {
  if (!frame?.cursor?.visible || frame.altScreen) return;
  const rows = frame.text.split(/\r?\n/);
  const row = rows[frame.cursor.y];
  if (!row || rows.slice(frame.cursor.y + 1).some(s => s.trim())) return;
  const prompt = parseShellPromptLine(row, true);
  return prompt.isPrompt && !prompt.trailing ? row.trimEnd() : undefined;
}

export function ownsResumeEcho(frame: ScreenSnapshot | null, prompt: string, command: string) {
  if (!frame?.cursor?.visible || frame.altScreen || !command || !prompt) return false;
  const rows = frame.text.split(/\r?\n/);
  if (rows.slice(frame.cursor.y + 1).some(s => s.trim())) return false;
  const first = rows.findLastIndex((r, i) => i <= frame.cursor!.y && r.startsWith(prompt));
  if (first < 0) return false;
  // VT snapshots can discard the separator at the right edge. Reconstitute
  // only terminal-width padding where the expected command really has it.
  let echo = rows[first]!.slice(prompt.length).trimStart();
  for (let i = first + 1; i <= frame.cursor.y; i++) {
    const next = rows[i];
    if (next === undefined) return false;
    if (command[echo.length] === " " && !next.startsWith(" ")) echo += " ";
    echo += next;
  }
  return echo === command;
}

function assertIdentity(original: Agent, current: Agent) {
  if (current.source !== original.source || current.key !== original.key || current.deviceId !== original.deviceId ||
      current.sessionClearedAt !== original.sessionClearedAt || (current.sessionKey && current.sessionKey !== original.sessionKey) ||
      current.interaction || current.statusKind || current.subscreen) throw new Error(OWNER_CHANGED);
}

function assertShell(owner: HcTerminal, now: HcTerminal | undefined, shell?: string) {
  if (!samePane(owner, now) || now.foreground?.pid !== owner.pid || !isActualBareShell(now) ||
      (shell && HcAdapter.harness(now).toLowerCase() !== shell)) throw new Error(OWNER_CHANGED);
}

/** Exit and relaunch have separate authority. A shell is not sufficient:
 * require the same owner/creation, reaped old PID and a freshly readable
 * archive. Do not kill, replay, or spawn in a second pane after uncertainty. */
export async function resumeInPlaceSwitch(agent: Agent, original: HcTerminal, request: SelectionRequest, io: ResumeServices) {
  // Snapshot and foreground RPCs can outlive the caller. A clock check
  // alone cannot release a stuck lease; racing alone permits late writes.
  let closed = false;
  let finish: (() => void) | undefined;
  const deadline = performance.now() + SWITCH_BUDGET_MS;
  const timeout = new Error("会话续接超时，未重试，请检查原终端");
  const checkTime = () => {
    if (closed || performance.now() >= deadline) throw timeout;
    io.ensureRunning();
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const alarm = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { closed = true; reject(timeout); }, SWITCH_BUDGET_MS);
  });
  try {
    const pending = switchBeforeDeadline(agent, original, request, io, checkTime, release => { finish = release; });
    return await Promise.race([pending, alarm]);
  } finally {
    closed = true;
    clearTimeout(timer);
    if (finish) { finish(); io.publish(); }
  }
}

async function switchBeforeDeadline(
  agent: Agent, original: HcTerminal, request: SelectionRequest, io: ResumeServices,
  checkTime: () => void, onStart: (release: () => void) => void,
) {
  const owner = structuredClone(original);
  const id = agent.localId;
  const key = agent.sessionKey!;
  const { hc, archive } = io;
  const [installed, meta, desc] = await Promise.all([io.installed(), archive.getSessionMeta(key), archive.resume(key)]);
  checkTime();
  const plan = planResumeSwitch(agent, owner, request, meta, desc, installed, io.liveHint());
  const checkBefore = async () => {
    checkTime();
    io.checkTarget();
    const footer = checkEditor(await hc.snapshotWithMeta(id, 0), plan.harness);
    if (footer.currentModel && agent.model && !sameModelId(footer.currentModel, agent.model) &&
        !agent.model.endsWith("/" + footer.currentModel)) throw new Error("当前模型已更换，请刷新");
    if (agent.queued || agent.queuedItems?.length) throw new Error("还有待发送的消息，请等本轮结束后切换");
  };
  await checkBefore();
  checkTime();
  const move = io.modelHandoffs.begin(agent, owner, plan);
  onStart(move.finish);
  const guard = () => {
    checkTime();
    move.current();
    assertIdentity(agent, io.active());
  };
  const fresh = async () => {
    guard();
    const t = await hc.inspectTerminal(id);
    guard();
    if (!samePane(owner, t) || !samePane(owner, hc.terminals.get(id))) throw new Error(OWNER_CHANGED);
    return t;
  };
  io.publish();
  const exitGuard: AgentPasteOptions = {
    checkTarget: () => { guard(); io.checkTarget(); },
    checkInspected: current => checkIdleTurn(owner, current),
    verifyForeground: checkBefore,
  };
  guardAgentPaste(hc, id, owner, exitGuard, plan.harness);
  await hc.input(id, "\x04", false, exitGuard);
  let shellTerm: HcTerminal | undefined;
  let prompt: string | undefined;
  const exitDeadline = performance.now() + EXIT_BUDGET_MS;
  let confirmedQuit = false;
  for (;;) {
    const t = await fresh();
    if (isActualBareShell(t) && t.foreground?.pid === owner.pid && reaped(agent.programPid!)) {
      prompt = resumePrompt(await hc.snapshotWithMeta(id, 0));
      if (prompt) { shellTerm = t; break; }
    } else if (t.foreground?.pid && t.foreground.pid !== owner.pid && t.foreground.pid !== agent.programPid) {
      throw new Error(OWNER_CHANGED);
    } else if (!confirmedQuit && t.foreground?.pid === agent.programPid) {
      // Some CLI versions require a second EOF. No blind second keystroke.
      const needsQuit = (s: string) => /\b(?:press\s+)?ctrl\+d\s+again\s+to\s+(?:quit|exit)\b/i.test(s);
      if (needsQuit((await hc.snapshotText(id, 0)).split("\n").slice(-6).join("\n"))) {
        const confirm = { ...exitGuard, verifyForeground: async () => {
          if (!needsQuit(await hc.snapshotText(id, 0))) throw new Error(OWNER_CHANGED);
          await exitGuard.verifyForeground!();
        } };
        confirmedQuit = true;
        await hc.input(id, "\x04", false, confirm);
      }
    }
    if (performance.now() >= exitDeadline) throw new Error("未确认原进程已退出并回到空闲命令行，未强制关闭");
    await sleep(REPAINT_MS);
  }
  const shell = HcAdapter.harness(shellTerm).toLowerCase();
  assertShell(owner, shellTerm, shell);
  const updated = await archive.resume(key);
  checkResumeArchive(plan, updated, installed);
  guard();
  await hc.list();
  guard();
  assertShell(owner, hc.terminals.get(id), shell);
  const command = io.wrap(formatInPlaceResumeCommand(plan.argv, plan.cwd, shellTerm.foreground?.cwd ?? shellTerm.cwd,
    process.platform === "win32", shell), shell, shellTerm);
  if (/\p{Cc}/u.test(command)) throw new Error("无法安全生成续接命令");
  let entering = false;
  const checkShell = () => {
    guard();
    assertShell(owner, hc.terminals.get(id), shell);
  };
  const verifyShell = async () => {
    const latest = await fresh();
    assertShell(owner, latest, shell);
    const shot = await hc.snapshotWithMeta(id, 0);
    if (entering ? !ownsResumeEcho(shot, prompt, command) : resumePrompt(shot) !== prompt) {
      throw new Error("命令行输入发生变化，未发送或提交续接命令");
    }
    checkShell();
  };
  move.launch();
  await hc.sendShell(id, command, true, {
    checkTarget: checkShell, verifyForeground: verifyShell, beforeEnter: async () => { entering = true; },
  });
  return await readBack(plan, agent, io, fresh, guard, move);
}

async function readBack(
  plan: ResumeModelPlan, previous: Agent, io: ResumeServices, fresh: () => Promise<HcTerminal>,
  guard: () => void, move: ReturnType<ModelHandoffs["begin"]>,
) {
  const { hc } = io;
  for (;;) {
    const t = await fresh();
    if (t.foreground?.pid && t.foreground.pid !== t.pid && !isActualBareShell(t)) {
      move.accept(t);
      const shot = await hc.snapshotWithMeta(previous.localId, 0);
      if (shot?.text.trim() && isGate(shot.text, plan.harness)) throw new Error("原会话已重新打开，请先处理终端提示");
      let observed;
      try { observed = checkEditor(shot, plan.harness); } catch { /* startup frame, not evidence */ }
      if (observed?.currentModel && isModelSelectionCurrent(plan, observed)) {
        await hc.list();
        guard();
        io.publish();
        const last = await fresh();
        move.accept(last);
        const cached = hc.terminals.get(previous.localId);
        if (!cached || !sameWorkingDirectory(plan, cached.foreground?.cwd ?? cached.cwd)) throw new Error(OWNER_CHANGED);
        move.accept(cached);
        const active = io.active();
        assertIdentity(previous, active);
        if (active.sessionKey && active.programPid === last.foreground?.pid && !active.isShell && !active.exitedToShell &&
            canonicalUnifloHarnessId(active.harness) === plan.harness) {
          guard();
          move.confirm(active, last);
          return { active, observed };
        }
      } else if (observed?.currentModel && !sameModelId(observed.currentModel, previous.model)) {
        throw new Error("实际回读与目标设置不同，请在原终端确认");
      }
    }
    await sleep(REPAINT_MS);
  }
}
