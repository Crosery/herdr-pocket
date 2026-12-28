import { setTimeout as wait } from "node:timers/promises";
import { normalizeSwitchHarness, type Agent } from "@herdr-pocket/protocol";
import { assertCodexComposer, ownsCodexModelLine, switchCodexEffort } from "./codexEffort.ts";
import { HcAdapter, isInteractiveApprovalOrQuestion, type HcTerminal } from "./hc.ts";
import { guardAgentPaste, type AgentPasteOptions } from "./hcWriteGuard.ts";
import { checkModelComposer } from "./modelComposer.ts";
import { pickerRows } from "./modelPicker.ts";
import { POST_SWITCH_POLL_INTERVALS_MS } from "./modelSwitchPlan.ts";
import { verifyModelSwitch } from "./modelSwitchVerifier.ts";
import type { SwitchTransport } from "./models.ts";

export interface ModelIO {
  hc: HcAdapter;
  herdr?: SwitchTransport["herdr"];
  assertForeground: () => void;
}

type Surface = "own" | "picker" | "empty" | "other";
const eraseLine = "\x15\x1b"; // Ctrl+U, Esc. Never interrupt, submit or replay.
function isPicker(text: string) {
  return pickerRows(text, "model").length > 0 || pickerRows(text, "effort").length > 0;
}

function genericSurface(text: string, harness: string, command: string): Surface {
  if (!text || isInteractiveApprovalOrQuestion(text)) return "other";
  try {
    checkModelComposer(text, harness, command);
    return "own";
  } catch {
    if (isPicker(text)) return "picker";
    try { checkModelComposer(text, harness); return "empty"; } catch { return "other"; }
  }
}

/** Refuse a newly active turn even if agent publication lags terminal.get.
 * A provider error at a proven idle prompt is not an approval. */
export function checkIdleTurn(target: HcTerminal, current: HcTerminal) {
  const status = HcAdapter.status(current);
  if (current.turn !== target.turn || HcAdapter.statusKind(current) ||
      (status !== "idle" && status !== "done" && !HcAdapter.errored(current))) {
    throw new Error("终端已开始新一轮或正在等待确认，已停止操作");
  }
}

/** The transaction owns exactly one literal slash line. On a transport error
 * we don't know how many bytes reached the editor. Re-read before cleanup and
 * once more on the acquired channel. Never assume the terminal stayed ours. */
async function transactional<T>(
  agent: Agent,
  io: ModelIO,
  run: (transport: SwitchTransport) => Promise<T>,
  confirmed: (result: T) => boolean,
): Promise<T> {
  const { hc, herdr, assertForeground } = io;
  const id = agent.localId;
  const codex = normalizeSwitchHarness(agent.harness) === "codex";
  const core = agent.source === "hc" || (codex && hc.terminals.has(id));
  const source = hc.terminals.get(id);
  const target = source && structuredClone(source);
  let line: string | undefined;
  let submitted = false;

  const surface = async (cmd: string): Promise<Surface> => {
    assertForeground();
    if (core && codex) {
      const frame = await hc.snapshotWithMeta(id, 0);
      if (!frame || isInteractiveApprovalOrQuestion(frame.text)) return "other";
      if (ownsCodexModelLine(frame, cmd)) return "own";
      if (isPicker(frame.text)) return "picker";
      try { assertCodexComposer(frame); return "empty"; } catch { return "other"; }
    }
    const text = core ? await hc.snapshotText(id, 0) : (await herdr?.read?.(id, 0))?.text ?? "";
    return genericSurface(text, agent.harness, cmd);
  };

  const rollback = async (cmd: string) => {
    const kind = await surface(cmd);
    if (kind !== "own" && !(kind === "picker" && submitted && /^\/(?:models?|effort)(?:\s|$)/.test(cmd))) return false;
    const verifyForeground = async () => {
      if (await surface(cmd) !== kind) throw new Error("终端输入已更换，保留当前内容");
    };
    if (core) {
      if (!target) throw new Error("原终端已关闭");
      const guard: AgentPasteOptions = {
        verifyForeground, checkTarget: assertForeground, checkInspected: live => checkIdleTurn(target, live),
      };
      guardAgentPaste(hc, id, target, guard, agent.harness);
      await hc.input(id, kind === "own" ? eraseLine : "\x1b", false, guard);
    } else {
      if (!herdr) throw new Error("无法核实原终端");
      await verifyForeground();
      assertForeground();
      await herdr.keys(id, kind === "own" ? ["ctrl+u", "esc"] : ["esc"]);
    }
    for (const delay of [0, ...POST_SWITCH_POLL_INTERVALS_MS]) {
      if (delay) await wait(delay);
      const after = await surface(cmd);
      assertForeground();
      if (after === "empty") return true;
      if (after === "other") break;
    }
    throw new Error("无法确认切换命令已撤销，请先检查终端输入框");
  };

  const transport: SwitchTransport = {
    assertForeground,
    hc: {
      send: async (addr, text, enter, opts) => {
        const command = enter && text.startsWith("/");
        if (command) { line = undefined; submitted = false; }
        const inspected = target?.pid && target.foreground?.pid ? target : undefined;
        const validate = opts?.checkTarget ?? assertForeground;
        await hc.send(addr, text, enter, {
          ...opts, harness: agent.harness,
          checkInspected: command && inspected ? live => checkIdleTurn(inspected, live) : undefined,
          verifyForeground: command ? async () => {
            await opts?.verifyForeground?.();
            if (await surface(text) !== (line ? "own" : "empty")) throw new Error("终端输入已变化，已停止操作");
          } : opts?.verifyForeground,
          checkTarget: () => {
            validate();
            // Arm only at the last pre-write boundary, never on intent or an attach failure.
            if (command) line = text;
          },
        }, inspected);
        if (command) submitted = true;
      },
      input: (addr, data) => hc.input(addr, data, false, { checkTarget: assertForeground }),
      keys: (addr, keys) => { assertForeground(); return hc.keys(addr, keys); },
      snapshotText: (addr, n) => hc.snapshotText(addr, n),
      snapshotWithMeta: (addr, n) => hc.snapshotWithMeta(addr, n),
    },
    herdr: herdr && {
      read: herdr.read?.bind(herdr),
      send: async (addr, text, enter) => {
        if (text.startsWith("/")) { line = undefined; submitted = false; }
        await herdr.send(addr, text, enter);
        if (text.startsWith("/")) line = text;
      },
      keys: async (addr, keys) => {
        assertForeground();
        await herdr.keys(addr, keys);
        if (keys.includes("enter")) submitted = true;
      },
    },
  };
  let result;
  try {
    result = await run(transport);
  } catch (error) {
    if (line) await rollback(line);
    throw error;
  }
  if (line && !confirmed(result) && await rollback(line)) throw new Error("终端未接受切换，已撤销输入");
  return result;
}

export function verifyPtyModelSwitch(
  agent: Agent, request: Parameters<typeof verifyModelSwitch>[1], io: ModelIO,
) {
  return transactional(agent, io, tr => verifyModelSwitch(agent, request, tr), r =>
    Boolean(r.modelRoles) || r.outcome?.status === "confirmed");
}

export function verifyPtyEffort(agent: Agent, effort: string, io: ModelIO, standalone = true) {
  return transactional(agent, io, tr => switchCodexEffort(agent, effort, {
    checkTarget: io.assertForeground, standalone,
    read: () => io.hc.snapshotText(agent.localId, 0),
    snapshot: () => io.hc.snapshotWithMeta(agent.localId, 0),
    send: (line, beforeEnter) => tr.hc.send(agent.localId, line, true, {
      checkTarget: io.assertForeground, beforeEnter, bracketedPaste: false,
    }),
  }), result => !!result);
}
