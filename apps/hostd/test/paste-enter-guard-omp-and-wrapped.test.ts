import assert from "node:assert/strict";
import { test } from "node:test";
import type { Agent } from "@herdr-pocket/protocol";
import { interactiveAgentPtyArgv } from "../src/agentPty.ts";
import { detectScreenInteraction, endsInPanel, HcAdapter, isInteractiveApprovalOrQuestion, type HcTerminal } from "../src/hc.ts";
import { Host } from "../src/host.ts";
import { confirmPasteSubmitted, inspectPasteSubmitScreen } from "../src/pasteEnterGuard.ts";

const RULE = "────────────────────────────────────────";
const OMP_BAND = " π > ⬢ claude-opus-4-6 · anthropic · ◕ xhigh > 📁 ~/proj > ⑂ main ▶─────55%─────┃─────1M ×1─";

function detectors(harness = "omp") {
  return {
    harness,
    detectInteraction: (s: string) => Boolean(detectScreenInteraction(s, { harness })),
    isApprovalOrQuestion: isInteractiveApprovalOrQuestion,
    endsInPanel,
  };
}

test("inspectPasteSubmitScreen recognizes real omp 19.6.0 band composer (single-line, wrapped, narrow band, box above) and vetoes modals", () => {
  const det = detectors("omp");

  // Single-line omp band prompt (no bottom border, no footer below)
  const ompSingle = [
    "Assistant completed previous turn.",
    OMP_BAND,
    "╰─ 请帮我排查为什么消息停在输入框里？",
  ].join("\n");
  assert.equal(inspectPasteSubmitScreen(ompSingle, "请帮我排查为什么消息停在输入框里？", det), "pending_paste");

  // Cleared omp band prompt
  assert.equal(inspectPasteSubmitScreen([OMP_BAND, "╰─ "].join("\n"), "请帮我排查为什么消息停在输入框里？", det), "empty");

  // Wrapped multi-line omp band prompt with trailing question mark
  const longQuestion = "请帮我检查一下 apps/hostd/src/hc.ts 里 send 函数在 wrapped 终端下为什么没有自动重试回车，是不是因为 verifyForeground 被误判了？";
  const ompWrapped = [
    OMP_BAND,
    "╰─ 请帮我检查一下 apps/hostd/src/hc.ts 里 send 函数在 wrapped 终端下",
    "为什么没有自动重试回车，是不是因为",
    "verifyForeground 被误判了？",
  ].join("\n");
  assert.equal(inspectPasteSubmitScreen(ompWrapped, longQuestion, det), "pending_paste");

  // Narrow-terminal 2-line wrapped top status band
  const ompNarrowBand = [
    "π > ⬢ claude-opus-4-6 · anthropic · ◕ xhigh",
    "> 📁 ~/proj > ⑂ main ▶─────55%─────┃─────1M ×1─",
    "╰─ 继续排查日志",
  ].join("\n");
  assert.equal(inspectPasteSubmitScreen(ompNarrowBand, "继续排查日志", det), "pending_paste");

  // Bordered box rendered above omp band must NOT shadow the active omp band composer below
  const ompWithBoxAbove = [
    "╭────────────────────────╮",
    "│ > old quoted box output │",
    "╰────────────────────────╯",
    OMP_BAND,
    "╰─ 请提交最终修复",
  ].join("\n");
  assert.equal(inspectPasteSubmitScreen(ompWithBoxAbove, "请提交最终修复", det), "pending_paste");

  // Strict modal vetoes in omp band mode
  assert.equal(
    inspectPasteSubmitScreen(["Secret detected in pasted text", OMP_BAND, "╰─ [LOCK] #1"].join("\n"), "token-secret-value-1234567890", det),
    "veto",
  );
  assert.equal(
    inspectPasteSubmitScreen([OMP_BAND, "Do you want to proceed?", "❯ 1. Yes", "  2. No"].join("\n"), "Yes", det),
    "veto",
  );
  assert.equal(
    inspectPasteSubmitScreen(["Allow tool execution?", OMP_BAND, "╰─ Yes"].join("\n"), "Yes", det),
    "veto",
  );
  assert.equal(
    inspectPasteSubmitScreen(["Do you trust the files in this folder?", OMP_BAND, "╰─ hello"].join("\n"), "hello", det),
    "veto",
  );
});

test("inspectPasteSubmitScreen accepts user prompts ending in ?/？, short replies, numbered prompts, Codex % left, and 26-line wraps while vetoing real modals", () => {
  const agyDet = detectors("antigravity");
  const codexDet = detectors("codex");

  // Prompts ending in ? / ？ and short replies in framed composer
  for (const prompt of ["为什么会报错？", "Why did enter fail?", "继续", "ok", "yes", "confirm", "1. 先检查日志"]) {
    const screen = [RULE, `> ${prompt}`, RULE, "Gemini · ctx · idle"].join("\n");
    assert.equal(inspectPasteSubmitScreen(screen, prompt, agyDet), "pending_paste", `expected pending_paste for: ${prompt}`);
  }

  // Wrapped multi-line question in framed composer
  const wrappedQuestion = "先检查一下终端里为什么粘贴后光标还在输入框末尾，再确认是不是需要补发一次回车？";
  const framedWrappedQuestion = [
    RULE,
    "> 先检查一下终端里为什么粘贴后光标还在输入框末尾，",
    "再确认是不是需要补发一次回车？",
    RULE,
    "ctx · idle",
  ].join("\n");
  assert.equal(inspectPasteSubmitScreen(framedWrappedQuestion, wrappedQuestion, agyDet), "pending_paste");

  // Codex unframed composer with `\d+% left` footer
  const codexUnframed = [
    "› 请帮我排查为什么这里卡住了？",
    "gpt-5.4 high · 92% left · ~/repo",
  ].join("\n");
  assert.equal(inspectPasteSubmitScreen(codexUnframed, "请帮我排查为什么这里卡住了？", codexDet), "pending_paste");

  // 26-line wrapped prompt in framed, unframed, and omp band composers
  const longLines = Array.from({ length: 26 }, (_, i) => `第${i + 1}行排查内容用于验证长文本自动换行检测`);
  const longSent = longLines.join("\n");
  const longFramed = [RULE, `> ${longLines[0]}`, ...longLines.slice(1), RULE, "ctx · idle"].join("\n");
  const longUnframed = [`› ${longLines[0]}`, ...longLines.slice(1), "gpt-5.4 · 85% left"].join("\n");
  const longOmpBand = [OMP_BAND, `╰─ ${longLines[0]}`, ...longLines.slice(1)].join("\n");
  assert.equal(inspectPasteSubmitScreen(longFramed, longSent, agyDet), "pending_paste");
  assert.equal(inspectPasteSubmitScreen(longUnframed, longSent, codexDet), "pending_paste");
  assert.equal(inspectPasteSubmitScreen(longOmpBand, longSent, detectors("omp")), "pending_paste");

  // Genuine approval / choice modals MUST STILL be strictly vetoed even when sentText matches an option word
  assert.equal(
    inspectPasteSubmitScreen(["Do you want to proceed?", "❯ 1. Yes", "  2. No"].join("\n"), "1. Yes", agyDet),
    "veto",
  );
  assert.equal(
    inspectPasteSubmitScreen(["Do you want to proceed?", "❯ 1. Yes", "  2. No", "? for shortcuts"].join("\n"), "1. Yes", agyDet),
    "veto",
  );
  assert.equal(
    inspectPasteSubmitScreen(["是否继续？ [y/n]", RULE, "> 继续", RULE, "ctx · idle"].join("\n"), "继续", agyDet),
    "veto",
  );
  assert.equal(
    inspectPasteSubmitScreen(["Allow tool execution?", RULE, "> ok", RULE, "? for shortcuts"].join("\n"), "ok", agyDet),
    "veto",
  );
  assert.equal(
    inspectPasteSubmitScreen(["Press Enter to confirm", RULE, "> confirm", RULE, "? for shortcuts"].join("\n"), "confirm", agyDet),
    "veto",
  );
});

test("inspectPasteSubmitScreen scopes WORKING_HINT_RE to active bottom/immediate-spinner area and ignores historical assistant prose", () => {
  const det = detectors("antigravity");

  // Earlier assistant prose mentioning `esc to interrupt` and `ctx · working` MUST NOT trigger "working"
  const proseAbove = [
    "Assistant: We audited WORKING_HINT_RE in pasteEnterGuard.ts.",
    "Previously mentioning esc to interrupt or ctx · working in a reply caused false working classification.",
    "Also 按 esc 中断 appeared in our Chinese release notes.",
    ...Array.from({ length: 12 }, (_, i) => `Explanation line ${i + 1} with normal details.`),
    RULE,
    "> 请开始修复这个回归",
    RULE,
    "Gemini · ctx · idle",
  ].join("\n");
  assert.equal(inspectPasteSubmitScreen(proseAbove, "请开始修复这个回归", det), "pending_paste");

  // Same prose in omp band mode
  const ompProseAbove = [
    "Note: we fixed the esc to interrupt regex in pasteEnterGuard.ts.",
    "Everything else looks clean.",
    OMP_BAND,
    "╰─ 继续执行",
  ].join("\n");
  assert.equal(inspectPasteSubmitScreen(ompProseAbove, "继续执行", detectors("omp")), "pending_paste");

  // Active working hints below composer and active spinner immediately above composer DO return "working"
  assert.equal(
    inspectPasteSubmitScreen([RULE, "> queued", RULE, "Gemini · ctx · working"].join("\n"), "queued", det),
    "working",
  );
  assert.equal(
    inspectPasteSubmitScreen(["✻ Thinking… (4s · esc to interrupt)", RULE, "> queued", RULE, "? for shortcuts"].join("\n"), "queued", det),
    "working",
  );
  assert.equal(
    inspectPasteSubmitScreen(["⠋ Running… (esc to interrupt)", OMP_BAND, "╰─ queued"].join("\n"), "queued", detectors("omp")),
    "working",
  );
});

test("confirmPasteSubmitted takes a final verification snapshot after the last retry to distinguish submitted vs unconfirmed vs veto", async () => {
  // Last retry clears the composer -> "submitted"
  const clearedFrames = [
    [OMP_BAND, "╰─ final retry works"].join("\n"),
    [OMP_BAND, "╰─ final retry works"].join("\n"),
    [OMP_BAND, "╰─ "].join("\n"),
  ];
  let idx1 = 0;
  let enters1 = 0;
  const submitted = await confirmPasteSubmitted({
    text: "final retry works",
    harness: "omp",
    retryDelaysMs: [0, 0],
    finalCheckDelayMs: 0,
    sleep: async () => {},
    canContinue: () => true,
    snapshot: async () => clearedFrames[idx1++] ?? null,
    sendEnter: async () => { enters1 += 1; },
  });
  assert.equal(submitted.status, "submitted");
  assert.equal(submitted.retries, 2);
  assert.equal(enters1, 2);
  assert.equal(idx1, 3, "must take final verification snapshot after last retry");

  // Still stuck in composer after final retry -> "unconfirmed"
  let idx2 = 0;
  let enters2 = 0;
  const stuck = await confirmPasteSubmitted({
    text: "still stuck in composer",
    harness: "omp",
    retryDelaysMs: [0, 0],
    finalCheckDelayMs: 0,
    sleep: async () => {},
    canContinue: () => true,
    snapshot: async () => {
      idx2 += 1;
      return [OMP_BAND, "╰─ still stuck in composer"].join("\n");
    },
    sendEnter: async () => { enters2 += 1; },
  });
  assert.equal(stuck.status, "unconfirmed");
  assert.equal(stuck.retries, 2);
  assert.equal(enters2, 2);
  assert.equal(idx2, 3);

  // Final snapshot shows Secret detected modal -> "veto"
  const vetoFrames = [
    [OMP_BAND, "╰─ pasted text"].join("\n"),
    [OMP_BAND, "╰─ pasted text"].join("\n"),
    ["Secret detected", OMP_BAND, "╰─ [LOCK] #1"].join("\n"),
  ];
  let idx3 = 0;
  const vetoed = await confirmPasteSubmitted({
    text: "pasted text",
    harness: "omp",
    retryDelaysMs: [0, 0],
    finalCheckDelayMs: 0,
    sleep: async () => {},
    canContinue: () => true,
    snapshot: async () => vetoFrames[idx3++] ?? null,
    sendEnter: async () => {},
  });
  assert.equal(vetoed.status, "veto");
  assert.equal(vetoed.retries, 2);
});

test("HcAdapter.send verifies wrapped pocket.launcher omp terminals, runs verifyForeground before retry Enter, and aborts if agent exits to shell", async (t) => {
  const hc = new HcAdapter("unused-hc");
  t.after(() => hc.stop());
  const address = "t_omp_wrapped";
  const argv = interactiveAgentPtyArgv(["omp"], "linux", "/bin/zsh");
  const liveTerm = (): HcTerminal => ({
    address,
    pid: 4100,
    created_ms: 99,
    argv,
    state: "live",
    cols: 120,
    rows: 40,
    labels: { "pocket.launcher": "omp" },
    foreground: { pid: process.pid, argv: ["node", "omp"], name: "omp" },
    status: { app: "omp", state: "idle" },
  });
  const exitedTerm = (): HcTerminal => ({
    ...liveTerm(),
    foreground: { pid: 4100, argv: ["/bin/zsh", "-i"], name: "zsh" },
  });

  // Case 1: Wrapped pocket.launcher agent stays alive -> retries Enter with live terminal.get verification and succeeds
  hc.terminals.set(address, liveTerm());
  hc.dismissSubscreens = async () => "none";
  const events: string[] = [];
  let snapIdx = 0;
  hc["oneShot"] = async (method) => {
    events.push(method);
    return { result: liveTerm() };
  };
  hc["screens"].paste = async (_addr, text, _c, _r, _enter, pasteOpts) => {
    assert.equal(typeof pasteOpts?.verifyForeground, "function");
    await pasteOpts?.verifyForeground?.();
    events.push(`paste:${text}`);
  };
  hc["screens"].snapshot = async () => ({
    text: snapIdx++ === 0 ? [OMP_BAND, "╰─ 继续排查？"].join("\n") : [OMP_BAND, "╰─ "].join("\n"),
    ansi: "",
    cols: 120,
    rows: 40,
  });
  hc["screens"].input = async (_addr, data) => {
    events.push(`input:${JSON.stringify(data)}`);
  };

  await hc.send(address, "继续排查？", true, { harness: "omp" });
  assert.deepEqual(events, ["terminal.get", "paste:继续排查？", "terminal.get", 'input:"\\r"']);

  // Case 2: Foreground exits to shell before retry Enter (cached subscription stale!) -> verifyForeground blocks Enter & rejects
  const exitEvents: string[] = [];
  let oneShotCount = 0;
  hc.terminals.set(address, liveTerm());
  hc["oneShot"] = async (method) => {
    oneShotCount += 1;
    exitEvents.push(`${method}#${oneShotCount}`);
    return { result: oneShotCount === 1 ? liveTerm() : exitedTerm() };
  };
  hc["screens"].paste = async (_addr, text, _c, _r, _enter, pasteOpts) => {
    await pasteOpts?.verifyForeground?.();
    exitEvents.push(`paste:${text}`);
  };
  hc["screens"].snapshot = async () => ({
    text: [OMP_BAND, "╰─ 仍在输入框里"].join("\n"),
    ansi: "",
    cols: 120,
    rows: 40,
  });
  hc["screens"].input = async (_addr, data) => {
    exitEvents.push(`input:${JSON.stringify(data)}`);
  };

  await assert.rejects(() => hc.send(address, "仍在输入框里", true, { harness: "omp" }), /agent foreground changed/);
  assert.deepEqual(exitEvents, ["terminal.get#1", "paste:仍在输入框里", "terminal.get#2"]);
});

test("HcAdapter.send captures beforeText for collapsed paste placeholders and honors demoted effective status", async (t) => {
  const hc = new HcAdapter("unused-hc");
  t.after(() => hc.stop());
  const address = "t_before_demoted";
  const longText = "line\n".repeat(30);
  const collapsed = [RULE, "> [Pasted text #1 +29 lines]", RULE, "? for shortcuts"].join("\n");
  const empty = [RULE, "> ", RULE, "? for shortcuts"].join("\n");

  // Case 1: Pre-existing collapsed placeholder already in beforeText -> must NOT retry Enter
  hc.terminals.set(address, {
    address,
    state: "live",
    pid: 500,
    created_ms: 1,
    cols: 120,
    rows: 40,
    foreground: { pid: process.pid, argv: ["antigravity"] },
    status: { app: "antigravity", state: "idle" },
  });
  hc.dismissSubscreens = async () => "none";
  let preExistingInputs = 0;
  hc["screens"].paste = async () => {};
  hc["screens"].snapshot = async () => ({ text: collapsed, ansi: "", cols: 120, rows: 40 });
  hc["screens"].input = async () => { preExistingInputs += 1; };

  await hc.send(address, longText, true, { harness: "antigravity" });
  assert.equal(preExistingInputs, 0, "pre-existing collapsed paste placeholder in beforeText must not trigger Enter retry");

  // Case 2: Raw status is stale "working" (falseWorking) while effective getStatus is "idle" + new collapsed paste -> retries Enter!
  hc.terminals.set(address, {
    address,
    state: "live",
    pid: 500,
    created_ms: 1,
    cols: 120,
    rows: 40,
    foreground: { pid: process.pid, argv: ["antigravity"] },
    status: { app: "antigravity", state: "working" },
  });
  let pasted = false;
  let postSnap = 0;
  let demotedInputs = 0;
  hc["screens"].paste = async () => { pasted = true; };
  hc["screens"].snapshot = async () => ({
    text: !pasted ? empty : postSnap++ === 0 ? collapsed : empty,
    ansi: "",
    cols: 120,
    rows: 40,
  });
  hc["screens"].input = async () => { demotedInputs += 1; };

  await hc.send(address, longText, true, { harness: "antigravity", getStatus: () => "idle" });
  assert.equal(demotedInputs, 1, "demoted falseWorking agent with new collapsed placeholder must retry Enter once");
});

test("Host.drainSendQueue restores dismissSubscreens for ChatUI sends and emits failed (never sent) when paste stays unconfirmed or vetoed", async (t) => {
  const host = new Host({
    config: { server: "http://127.0.0.1:9", token: "tok", deviceId: "dev1", name: "test-host" },
    autoStartUniflo: false,
    log: () => {},
  });
  t.after(() => host.stop());

  type QueueEv = { queueId?: string; status?: string; position?: number; message?: string };
  const hx = host as unknown as {
    agents: Agent[];
    selfByKey: Map<string, Agent>;
    queueEvent: (key: string, ev: QueueEv) => void;
    drainSendQueue: (a: Agent) => Promise<void>;
    enqueueSend: (a: Agent, text: string, enter: boolean, delivery: "auto" | "steer") => { id: string; position: number };
  };

  const agent: Agent = {
    key: "dev1/hc:t_chat",
    deviceId: "dev1",
    source: "hc",
    localId: "t_chat",
    harness: "omp",
    status: "idle",
    cwd: "/tmp/demo",
    isShell: false,
    updatedAt: Date.now(),
  };
  hx.agents = [agent];
  hx.selfByKey.set(agent.key, agent);

  host.hc.terminals.set("t_chat", {
    address: "t_chat",
    state: "live",
    pid: 600,
    created_ms: 5,
    cols: 120,
    rows: 40,
    labels: { "pocket.launcher": "omp" },
    foreground: { pid: process.pid, argv: ["node", "omp"], name: "omp" },
    status: { app: "omp", state: "idle" },
  });
  host.hc["oneShot"] = async () => ({ result: host.hc.terminals.get("t_chat") });

  let dismissCalls = 0;
  const origDismiss = host.hc.dismissSubscreens.bind(host.hc);
  host.hc.dismissSubscreens = async (addr, guard) => {
    dismissCalls += 1;
    await guard?.();
    return "none";
  };

  const updates: QueueEv[] = [];
  const origQueueEvent = hx.queueEvent.bind(host);
  hx.queueEvent = (key, ev) => {
    updates.push(ev);
    origQueueEvent(key, ev);
  };

  // Case 1: Paste remains stuck in omp band composer even after all retries -> queue emits "failed", never "sent"
  host.hc["screens"].paste = async () => {};
  host.hc["screens"].snapshot = async () => ({
    text: [OMP_BAND, "╰─ 卡在输入框里的消息"].join("\n"),
    ansi: "",
    cols: 120,
    rows: 40,
  });
  host.hc["screens"].input = async () => {};

  hx.enqueueSend(agent, "卡在输入框里的消息", true, "auto");
  const deadline1 = Date.now() + 3000;
  while (Date.now() < deadline1 && !updates.some((u) => u.status === "failed" || u.status === "sent")) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(dismissCalls, 1, "ChatUI drainSendQueue must run dismissSubscreens even with checkTarget");
  assert.equal(updates.some((u) => u.status === "sent"), false, "unconfirmed paste must NEVER emit status=sent");
  const failed1 = updates.find((u) => u.status === "failed");
  assert.ok(failed1, "unconfirmed paste must emit status=failed");
  assert.match(failed1.message ?? "", /仍未提交/);

  // Case 2: Post-paste snapshot shows omp Secret detected veto modal -> emits "failed", never "sent"
  updates.length = 0;
  host.hc["screens"].snapshot = async () => ({
    text: ["Secret detected", OMP_BAND, "╰─ [LOCK] #1"].join("\n"),
    ansi: "",
    cols: 120,
    rows: 40,
  });
  hx.enqueueSend(agent, "secret-bearing-prompt", true, "auto");
  const deadline2 = Date.now() + 3000;
  while (Date.now() < deadline2 && !updates.some((u) => u.status === "failed" || u.status === "sent")) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(updates.some((u) => u.status === "sent"), false, "vetoed paste must NEVER emit status=sent");
  const failed2 = updates.find((u) => u.status === "failed");
  assert.ok(failed2, "vetoed paste must emit status=failed");
  assert.match(failed2.message ?? "", /确认或拦截/);

  // Restore original dismissSubscreens reference cleanly and verify dismissSubscreens aborts before Esc if wrapped agent exited to shell
  host.hc.dismissSubscreens = origDismiss;
  let escInputs = 0;
  host.hc["oneShot"] = async () => ({
    result: {
      ...host.hc.terminals.get("t_chat")!,
      foreground: { pid: 600, argv: ["/bin/zsh", "-i"], name: "zsh" },
    },
  });
  host.hc["screens"].snapshot = async () => ({
    text: "Swarm board  2 agents\ntab switch pane · esc back",
    ansi: "",
    cols: 120,
    rows: 40,
  });
  host.hc["screens"].input = async () => { escInputs += 1; };
  updates.length = 0;
  hx.enqueueSend(agent, "hello after exit", true, "auto");
  const deadline3 = Date.now() + 2000;
  while (Date.now() < deadline3 && !updates.some((u) => u.status === "failed" || u.status === "sent")) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(escInputs, 0, "dismissSubscreens must never inject Esc after wrapped foreground exited to shell");
  assert.equal(updates.some((u) => u.status === "failed"), true);
});
