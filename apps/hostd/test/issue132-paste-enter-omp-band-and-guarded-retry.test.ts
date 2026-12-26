/**
 * Permanent regression & adversarial test suite for GitHub Issue #132:
 * - Restores guarded post-paste Enter verification for managed `pocket.launcher` /
 *   wrapper-shell agents while running live `verifyForeground` (`terminal.get`) +
 *   `checkTarget` right before every retry `\r` (zero shell leakage on exit).
 * - Adds `omp 19.6.0` `band` & `box` composer recognition, `[Paste #N]` placeholders,
 *   and scoped `WORKING_HINT_RE` (scrollback prose never suppresses stuck-paste retry).
 * - Makes composer prompt/choice filtering `sentText`-aware so `?`/`？`, `"继续"`,
 *   `"ok"`, `"yes"`, and `"1. ..."` retry when stuck while hard modals stay vetoed.
 * - Restores `dismissSubscreens` in `drainSendQueue`, preserves host-calibrated
 *   `falseWorking`/`falseReviewBlocked` status, performs final post-retry verify,
 *   and emits `queueEvent({ status: "failed" })` on positive `pending_paste`/`veto`.
 */
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { Agent } from "@herdr-pocket/protocol";
import { interactiveAgentPtyArgv } from "../src/agentPty.ts";
import {
  HcAdapter,
  detectScreenInteraction,
  endsInPanel,
  isInteractiveApprovalOrQuestion,
  type HcTerminal,
} from "../src/hc.ts";
import { Host } from "../src/host.ts";
import {
  PASTE_ENTER_NOT_ACCEPTED_ERROR,
  canContinuePasteVerifyStatus,
  confirmPasteSubmitted,
  inspectPasteSubmitScreen,
  shouldVerifyPasteSubmit,
} from "../src/pasteEnterGuard.ts";

interface CapturedQueueEvent {
  queueId: string;
  status: string;
  position: number;
  message?: string;
}

const RULE = "────────────────────────────────────────";

function makeDetectors(harness = "omp") {
  return {
    harness,
    detectInteraction: (s: string) => Boolean(detectScreenInteraction(s, { harness })),
    isApprovalOrQuestion: isInteractiveApprovalOrQuestion,
    endsInPanel,
  };
}

function makeManagedTerm(address: string, harness: string, opts: {
  pid?: number;
  fgPid?: number;
  statusState?: string;
  fgArgv?: string[];
} = {}): HcTerminal {
  const pid = opts.pid ?? 4100;
  const fgPid = opts.fgPid ?? process.pid;
  const argv = interactiveAgentPtyArgv([harness], "linux", "/bin/zsh");
  return {
    address,
    state: "live",
    pid,
    created_ms: 1700000000000,
    cols: 120,
    rows: 40,
    argv,
    labels: { "pocket.launcher": harness },
    foreground: { pid: fgPid, argv: opts.fgArgv ?? ["node", `/usr/local/bin/${harness}`] },
    status: { app: harness, state: opts.statusState ?? "idle" },
  };
}

function makeHostWithQueueCapture(t: TestContext): {
  host: Host;
  queueEvents: Array<{ agent: string; event: CapturedQueueEvent }>;
} {
  const host = new Host({
    config: { server: "http://127.0.0.1:1", token: "tok", deviceId: "dev1", name: "demo-host" },
    autoStartUniflo: false,
    log: () => {},
  });
  t.after(() => host.stop());
  const queueEvents: Array<{ agent: string; event: CapturedQueueEvent }> = [];
  (host as unknown as { sources: string[] }).sources = ["hc"];
  (host as unknown as { queueEvent: (agent: string, event: CapturedQueueEvent) => void }).queueEvent = (agent, event) => {
    queueEvents.push({ agent, event });
  };
  return { host, queueEvents };
}

async function waitForQueueTerminalEvent(
  events: Array<{ agent: string; event: CapturedQueueEvent }>,
  queueId: string,
  timeoutMs = 3500,
): Promise<CapturedQueueEvent> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = events.find(
      (e) => e.event.queueId === queueId && (e.event.status === "sent" || e.event.status === "failed"),
    );
    if (found) return found.event;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`timed out waiting for terminal queue event for ${queueId}; got=${JSON.stringify(events)}`);
}

// ---------------------------------------------------------------------------
// 1. omp 19.6.0 band & box composer recognition + [Paste #N]
// ---------------------------------------------------------------------------

test("inspectPasteSubmitScreen recognizes omp 19.6.0 band & box composers, powerline caps, multi-line, [Paste #N], and working headers", () => {
  const detectors = makeDetectors("omp");

  // Single-line omp band
  const bandSingle = [
    "上次回复完成了。",
    "π > Claude Opus 4.6 > ~/workspace/demo > main | 12%",
    "╰─ 请帮我排查一下登录报错",
  ].join("\n");
  assert.equal(inspectPasteSubmitScreen(bandSingle, "请帮我排查一下登录报错", detectors), "pending_paste");

  // Empty omp band
  const bandEmpty = [
    "上次回复完成了。",
    "π > Claude Opus 4.6 > ~/workspace/demo > main | 12%",
    "╰─ ",
  ].join("\n");
  assert.equal(inspectPasteSubmitScreen(bandEmpty, "请帮我排查一下登录报错", detectors), "empty");

  // Powerline cap glyphs + multi-line continuation to end of tail (no bottom border / no footer)
  const multiText = "请依次执行：\n第一行检查配置\n第二行重启服务\n第三行核对日志";
  const bandPowerlineMulti = [
    "\uE0B6 π \uE0B0 Claude Sonnet 4.6 \uE0B0 ~/workspace/demo \uE0B0 main \uE0B4",
    "╰─ 请依次执行：",
    "第一行检查配置",
    "第二行重启服务",
    "第三行核对日志",
  ].join("\n");
  assert.equal(inspectPasteSubmitScreen(bandPowerlineMulti, multiText, detectors), "pending_paste");

  // Scrollback markdown box above omp band must NOT shadow the real bottom omp band composer
  const bandAfterScrollbackBox = [
    "╭────────────────────────╮",
    "│ > historical example   │",
    "╰────────────────────────╯",
    "π > Claude Opus 4.6 · 15%",
    "╰─ 检查一下这条新消息",
  ].join("\n");
  assert.equal(inspectPasteSubmitScreen(bandAfterScrollbackBox, "检查一下这条新消息", detectors), "pending_paste");

  // omp [Paste #1, +20 lines] and [Paste #1, 1234 chars] placeholders
  const longMultiline = Array.from({ length: 21 }, (_, idx) => `line-${idx + 1}`).join("\n");
  const bandPasteLines = [
    "π > Claude Opus 4.6 · 15%",
    "╰─ [Paste #1, +20 lines]",
  ].join("\n");
  assert.equal(
    inspectPasteSubmitScreen(bandPasteLines, longMultiline, { ...detectors, beforeText: bandEmpty }),
    "pending_paste",
  );
  assert.equal(
    inspectPasteSubmitScreen(bandPasteLines, longMultiline, { ...detectors, beforeText: bandPasteLines }),
    "unknown",
  );

  const longSingleLine = "x".repeat(1234);
  const bandPasteChars = [
    "π > Claude Opus 4.6 · 15%",
    "╰─ [Paste #1, 1234 chars]",
  ].join("\n");
  assert.equal(
    inspectPasteSubmitScreen(bandPasteChars, longSingleLine, { ...detectors, beforeText: bandEmpty }),
    "pending_paste",
  );

  // omp band working headers: braille spinner, circle spinner, esc glyph, turn timer
  for (const workingHeader of [
    "π ⠋ > Claude Opus 4.6 > ~/workspace/demo",
    "\uE0B6 π \uE0B0 ◐ Thinking \uE0B0 ~/workspace/demo",
    "π > Claude Opus 4.6 > ⎋ > ~/workspace/demo",
    "π > Claude Opus 4.6 > 12.4s > ~/workspace/demo",
    "\uE0B6 π \uE0B0 Claude Opus 4.6 \uE0B0 3s \uE0B0 ~/workspace/demo",
  ]) {
    const screen = [workingHeader, "╰─ 排队中的下一条消息"].join("\n");
    assert.equal(
      inspectPasteSubmitScreen(screen, "排队中的下一条消息", detectors),
      "working",
      `expected working for header=${JSON.stringify(workingHeader)}`,
    );
  }

  // omp box style (`╰─ ... ─╯`), both under band header and standalone, single-line & multi-line & empty
  const boxWithBand = [
    "π > Claude Opus 4.6 · 10%",
    "╰─ 检查一下 omp box 样式 ─╯",
  ].join("\n");
  assert.equal(inspectPasteSubmitScreen(boxWithBand, "检查一下 omp box 样式", detectors), "pending_paste");

  const boxStandalone = [
    "上一轮回答已结束。",
    "╰─ 检查一下独立 box 样式 ─╯",
  ].join("\n");
  assert.equal(inspectPasteSubmitScreen(boxStandalone, "检查一下独立 box 样式", detectors), "pending_paste");

  const boxMultiline = [
    "上一轮回答已结束。",
    "╰─ 第一行内容",
    "第二行内容 ─╯",
  ].join("\n");
  assert.equal(inspectPasteSubmitScreen(boxMultiline, "第一行内容\n第二行内容", detectors), "pending_paste");

  const boxEmpty = [
    "上一轮回答已结束。",
    "╰─   ─╯",
  ].join("\n");
  assert.equal(inspectPasteSubmitScreen(boxEmpty, "检查一下独立 box 样式", detectors), "empty");

  // Panel with `╰─ Esc to close ─╯` MUST still return "veto", never misclassified as omp_box
  const usagePanel = ["╭─ Usage ─╮", "│ Used: 42% │", "╰─ Esc to close ─╯"].join("\n");
  assert.equal(inspectPasteSubmitScreen(usagePanel, "Esc to close", detectors), "veto");
});

// ---------------------------------------------------------------------------
// 2. sentText-aware prompt/choice filtering vs hard modal vetoes
// ---------------------------------------------------------------------------

test("inspectPasteSubmitScreen retries stuck ?/？, wrapped questions, 继续, ok, yes, and numbered prompts while strictly vetoing real modals", () => {
  const agyDetectors = makeDetectors("antigravity");
  const ompDetectors = makeDetectors("omp");

  // Single-line questions (? / ？), 继续, ok, yes, numbered item across framed, unframed, omp band & box
  const stuckPrompts = [
    "为什么这个接口返回 500？",
    "Why did the worker restart?",
    "继续",
    "ok",
    "yes",
    "1. 检查日志",
  ];
  for (const prompt of stuckPrompts) {
    const framed = [RULE, `> ${prompt}`, RULE, "Gemini 4 Neon · ctx · idle"].join("\n");
    assert.equal(inspectPasteSubmitScreen(framed, prompt, agyDetectors), "pending_paste", `framed: ${prompt}`);

    const unframed = [`› ${prompt}`, "? for shortcuts"].join("\n");
    assert.equal(inspectPasteSubmitScreen(unframed, prompt, agyDetectors), "pending_paste", `unframed: ${prompt}`);

    const ompBand = ["π > Claude Opus 4.6 > ~/workspace/demo", `╰─ ${prompt}`].join("\n");
    assert.equal(inspectPasteSubmitScreen(ompBand, prompt, ompDetectors), "pending_paste", `ompBand: ${prompt}`);

    const ompBox = ["完成。", `╰─ ${prompt} ─╯`].join("\n");
    assert.equal(inspectPasteSubmitScreen(ompBox, prompt, ompDetectors), "pending_paste", `ompBox: ${prompt}`);
  }

  // Long question wrapped across 2 terminal lines where line 2 ends with ？ / ?
  const wrappedCn = "请问一下这个服务在昨天下午重启之后为什么突然开始报连接超时错误？";
  const framedWrappedCn = [
    RULE,
    "> 请问一下这个服务在昨天下午重启之后为什",
    "么突然开始报连接超时错误？",
    RULE,
    "Gemini 4 Neon · ctx · idle",
  ].join("\n");
  assert.equal(inspectPasteSubmitScreen(framedWrappedCn, wrappedCn, agyDetectors), "pending_paste");

  const ompWrappedEn = "Can you inspect the host daemon logs and explain why Enter was dropped?";
  const bandWrappedEn = [
    "π > Claude Opus 4.6 > ~/workspace/demo",
    "╰─ Can you inspect the host daemon logs and",
    "explain why Enter was dropped?",
  ].join("\n");
  assert.equal(inspectPasteSubmitScreen(bandWrappedEn, ompWrappedEn, ompDetectors), "pending_paste");

  // Real modals MUST STILL return "veto" even when sentText looks like a choice or confirmation!
  assert.equal(
    inspectPasteSubmitScreen(
      ["Do you want to proceed?", "❯ 1. Yes", "  2. No"].join("\n"),
      "Yes",
      agyDetectors,
    ),
    "veto",
  );
  assert.equal(
    inspectPasteSubmitScreen(
      ["Do you want to proceed?", RULE, "> yes", RULE, "? for shortcuts"].join("\n"),
      "yes",
      agyDetectors,
    ),
    "veto",
  );
  assert.equal(
    inspectPasteSubmitScreen(
      ["授权确认", "是否允许执行 rm -rf ./build 吗？", "❯ 1. 允许一次", "  2. 拒绝"].join("\n"),
      "继续",
      agyDetectors,
    ),
    "veto",
  );
  assert.equal(
    inspectPasteSubmitScreen(
      ["Do you trust the files in this folder?", "π > Claude Opus 4.6", "╰─ ok"].join("\n"),
      "ok",
      ompDetectors,
    ),
    "veto",
  );
  assert.equal(
    inspectPasteSubmitScreen(
      ["Secret detected in pasted text", "π > Claude Opus 4.6", "╰─ [LOCK #1]"].join("\n"),
      "token-value-1234567890",
      ompDetectors,
    ),
    "veto",
  );
  assert.equal(
    inspectPasteSubmitScreen(
      [RULE, "> ❯ Allow once", RULE, "? for shortcuts"].join("\n"),
      "Allow once",
      agyDetectors,
    ),
    "veto",
  );
  assert.equal(
    inspectPasteSubmitScreen(
      [RULE, "> Please sign in with Google", RULE, "? for shortcuts"].join("\n"),
      "Please sign in with Google",
      agyDetectors,
    ),
    "veto",
  );
  // Unmatched confirm-button frame when sentText is unrelated must NOT trigger pending_paste
  assert.equal(
    inspectPasteSubmitScreen(
      [RULE, "❯ Yes", RULE, "? for shortcuts"].join("\n"),
      "完全不同的消息内容",
      agyDetectors,
    ),
    "unknown",
  );
});

// ---------------------------------------------------------------------------
// 3. Scoped WORKING_HINT_RE
// ---------------------------------------------------------------------------

test("inspectPasteSubmitScreen ignores historical scrollback mentioning esc to interrupt while honoring active hints", () => {
  const detectors = makeDetectors("antigravity");

  // Historical scrollback > 3 lines above and plain prose 1 line above idle composer
  const withScrollbackProse = [
    "文档说明：在运行过程中用户可以按 esc to interrupt 中断当前回合。",
    "如果状态栏显示 ctx · working，代表后台仍在运行。",
    "已排查完毕，未发现异常。",
    "按 esc 中断 仅在工具卡死时使用。",
    RULE,
    "> 请继续执行下一步",
    RULE,
    "Gemini 4 Neon · ctx · idle",
  ].join("\n");
  assert.equal(inspectPasteSubmitScreen(withScrollbackProse, "请继续执行下一步", detectors), "pending_paste");

  // Same historical prose above an omp band composer
  const ompWithScrollback = [
    "Tip: press esc to interrupt if a command hangs.",
    "π > Claude Opus 4.6 > ~/workspace/demo",
    "╰─ 继续检查构建日志",
  ].join("\n");
  assert.equal(inspectPasteSubmitScreen(ompWithScrollback, "继续检查构建日志", makeDetectors("omp")), "pending_paste");

  // Genuine active spinner or parenthesized inline working hint immediately above composer -> "working"
  const activeSpinnerAbove = [
    "已完成第一步。",
    "⠋ Running tests (14s · esc to interrupt)",
    RULE,
    "> 排队中的消息",
    RULE,
    "Gemini 4 Neon · 20% ctx",
  ].join("\n");
  assert.equal(inspectPasteSubmitScreen(activeSpinnerAbove, "排队中的消息", detectors), "working");

  const activeParenthesizedAbove = [
    "思考中 (按 esc 中断)",
    RULE,
    "> 排队中的消息",
    RULE,
    "Gemini 4 Neon · 20% ctx",
  ].join("\n");
  assert.equal(inspectPasteSubmitScreen(activeParenthesizedAbove, "排队中的消息", detectors), "working");

  // Working footer BELOW composer -> "working"
  const workingFooterBelow = [
    RULE,
    "> 排队中的消息",
    RULE,
    "Gemini 4 Neon · ctx · working",
  ].join("\n");
  assert.equal(inspectPasteSubmitScreen(workingFooterBelow, "排队中的消息", detectors), "working");

  // No composer range: working hint in bottom 6 lines -> "working", far-above scrollback -> "unknown"
  const noRangeFarAbove = [
    "Old log: press esc to interrupt",
    "line 1",
    "line 2",
    "line 3",
    "line 4",
    "line 5",
    "line 6",
    "line 7",
  ].join("\n");
  assert.equal(inspectPasteSubmitScreen(noRangeFarAbove, "hello", detectors), "unknown");
});

// ---------------------------------------------------------------------------
// 4. confirmPasteSubmitted final post-retry verify & foreground-error handling
// ---------------------------------------------------------------------------

test("confirmPasteSubmitted performs final verification after the last retry and stops cleanly on foreground errors", async () => {
  // 2 retries, then final verify sees empty -> returns "empty" with retries=2
  const framesCleared = [
    ["π > Claude Opus 4.6", "╰─ 卡住的消息"].join("\n"),
    ["π > Claude Opus 4.6", "╰─ 卡住的消息"].join("\n"),
    ["π > Claude Opus 4.6", "╰─ "].join("\n"),
  ];
  let idx = 0;
  const sleeps: number[] = [];
  let enters = 0;
  const clearedRes = await confirmPasteSubmitted({
    text: "卡住的消息",
    retryDelaysMs: [10, 20],
    sleep: async (ms) => { sleeps.push(ms); },
    canContinue: () => true,
    snapshot: async () => framesCleared[idx++] ?? null,
    sendEnter: async () => { enters += 1; },
  });
  assert.equal(clearedRes.status, "empty");
  assert.equal(clearedRes.retries, 2);
  assert.equal(enters, 2);
  assert.deepEqual(sleeps, [10, 20, 10], "must wait retryDelaysMs[0] before final verification snapshot");

  // 2 retries, final verify STILL pending_paste -> returns "pending_paste" (not "unconfirmed")
  const zeroSleeps: number[] = [];
  const stuckRes = await confirmPasteSubmitted({
    text: "卡住的消息",
    retryDelaysMs: [0, 0],
    sleep: async (ms) => { zeroSleeps.push(ms); },
    canContinue: () => true,
    snapshot: async () => ["π > Claude Opus 4.6", "╰─ 卡住的消息"].join("\n"),
    sendEnter: async () => {},
  });
  assert.equal(stuckRes.status, "pending_paste");
  assert.equal(stuckRes.retries, 2);
  assert.deepEqual(zeroSleeps, [], "all-zero retryDelaysMs must use 0ms final settle delay");

  // Foreground mismatch error inside sendEnter returns "stopped" with 0 retries
  const fgErrRes = await confirmPasteSubmitted({
    text: "卡住的消息",
    retryDelaysMs: [0, 0],
    sleep: async () => {},
    canContinue: () => true,
    snapshot: async () => ["π > Claude Opus 4.6", "╰─ 卡住的消息"].join("\n"),
    sendEnter: async () => { throw new Error("agent foreground changed"); },
  });
  assert.equal(fgErrRes.status, "stopped");
  assert.equal(fgErrRes.retries, 0);

  // Status transition truth table helper
  assert.equal(canContinuePasteVerifyStatus("idle", "idle"), true);
  assert.equal(canContinuePasteVerifyStatus("idle", "working"), false);
  assert.equal(canContinuePasteVerifyStatus("done", "blocked"), false);
  assert.equal(canContinuePasteVerifyStatus("working", "working"), true);
  assert.equal(canContinuePasteVerifyStatus("working", "blocked"), false);
  assert.equal(canContinuePasteVerifyStatus("blocked", "blocked"), true);
  assert.equal(canContinuePasteVerifyStatus("blocked", "working"), false);
  assert.equal(canContinuePasteVerifyStatus("idle", "unknown"), false);
});

// ---------------------------------------------------------------------------
// 5. Managed pocket.launcher / wrapper-shell agent live verifyForeground + retry
// ---------------------------------------------------------------------------

test("HcAdapter.send runs guarded post-paste retry on managed pocket.launcher agents and verifies live foreground before retry Enter", async () => {
  const hc = new HcAdapter("unused-hc");
  const addr = "t-managed-ok";
  const term = makeManagedTerm(addr, "omp", { statusState: "idle" });
  hc.terminals.set(addr, term);

  const trace: string[] = [];
  hc["oneShot"] = async (method, params) => {
    assert.equal(method, "terminal.get");
    assert.deepEqual(params, { terminal: addr });
    trace.push("terminal.get");
    return { result: term };
  };

  let pasted = false;
  let postSnaps = 0;
  const fakeScreens = {
    paste: async (_a: string, text: string, _c?: number, _r?: number, _e?: boolean, opts?: { verifyForeground?: () => Promise<void>; checkTarget?: () => void }) => {
      await opts?.verifyForeground?.();
      opts?.checkTarget?.();
      trace.push(`paste:${text}`);
      pasted = true;
    },
    snapshot: async () => ({
      text: !pasted
        ? "π > Claude Opus 4.6 > ~/workspace/demo\n╰─ "
        : postSnaps++ === 0
          ? "π > Claude Opus 4.6 > ~/workspace/demo\n╰─ 为什么会卡住？"
          : "π > Claude Opus 4.6 > ~/workspace/demo\n╰─ ",
      ansi: "",
      cols: 120,
      rows: 40,
    }),
    input: async (_a: string, data: string) => {
      trace.push(`input:${JSON.stringify(data)}`);
    },
  };
  (hc as unknown as { screens: typeof fakeScreens }).screens = fakeScreens;

  await hc.send(addr, "为什么会卡住？", true, {
    harness: "omp",
    dismissSubscreens: true,
    checkTarget: () => { trace.push("checkTarget"); },
  });

  // Order proves: checkTarget before/after dismissSubscreens, verifyForeground+checkTarget during paste,
  // AND live terminal.get + checkTarget right before retry "\r"!
  const retryIdx = trace.indexOf('input:"\\r"');
  assert.ok(retryIdx > 0, `expected retry Enter in trace=${JSON.stringify(trace)}`);
  assert.equal(trace[retryIdx - 1], "checkTarget", "checkTarget must run immediately before retry Enter");
  assert.equal(trace[retryIdx - 2], "terminal.get", "live terminal.get verifyForeground must run before retry Enter");
  assert.equal(trace.filter((e) => e === 'input:"\\r"').length, 1);

  // Explicit `inspected` arg must still skip post-paste verification (preserving Issue #52 / v0.3.47b1)
  assert.equal(
    shouldVerifyPasteSubmit({ enter: true, text: "hello", status: "idle", hasVerifyForeground: true, isShell: false }),
    false,
  );
});

test("HcAdapter.send aborts post-paste retry with ZERO extra Enter when managed agent exits to shell before retry", async () => {
  const hc = new HcAdapter("unused-hc");
  const addr = "t-managed-exit";
  const runningTerm = makeManagedTerm(addr, "omp", { statusState: "idle" });
  const exitedTerm: HcTerminal = {
    ...runningTerm,
    foreground: { pid: runningTerm.pid, argv: ["/bin/zsh", "-i"] },
  };
  hc.terminals.set(addr, runningTerm); // Deliberately stale cache!

  let gets = 0;
  hc["oneShot"] = async (method) => {
    assert.equal(method, "terminal.get");
    gets += 1;
    // First terminal.get (inside paste) sees live agent; second (inside retry sendEnter) sees exited shell!
    return { result: gets === 1 ? runningTerm : exitedTerm };
  };

  let pasted = false;
  const extraInputs: string[] = [];
  const fakeScreens = {
    paste: async (_a: string, _t: string, _c?: number, _r?: number, _e?: boolean, opts?: { verifyForeground?: () => Promise<void> }) => {
      await opts?.verifyForeground?.();
      pasted = true;
    },
    snapshot: async () => ({
      text: !pasted
        ? "π > Claude Opus 4.6\n╰─ "
        : "π > Claude Opus 4.6\n╰─ 这条消息绝不能发到shell",
      ansi: "",
      cols: 120,
      rows: 40,
    }),
    input: async (_a: string, data: string) => {
      extraInputs.push(data);
    },
  };
  (hc as unknown as { screens: typeof fakeScreens }).screens = fakeScreens;

  await hc.send(addr, "这条消息绝不能发到shell", true, { harness: "omp", dismissSubscreens: true });
  assert.equal(gets, 2, "must query live terminal.get before retry Enter");
  assert.deepEqual(extraInputs, [], "exited shell must NEVER receive retry \\r");
});

// ---------------------------------------------------------------------------
// 6. Host drainSendQueue E2E: dismissSubscreens, calibratedStatus, failed vs sent
// ---------------------------------------------------------------------------

test("Host drainSendQueue restores dismissSubscreens despite checkTarget, preserves falseWorking/falseReviewBlocked calibration, and emits failed on positive pending_paste/veto", async (t) => {
  const { host, queueEvents } = makeHostWithQueueCapture(t);
  const handlers = (host as unknown as { handlers: Record<string, (p: unknown, from: string) => Promise<{ queueId: string }>> }).handlers;

  // --- Scenario A: Subscreen open + falseWorking demoted to "done" + long paste [Paste #1, +20 lines] ---
  const addrA = "t-host-a";
  const termA = makeManagedTerm(addrA, "antigravity", { statusState: "working" });
  host.hc.terminals.set(addrA, termA);
  host.hc["oneShot"] = async () => ({ result: termA });

  const agentA: Agent = {
    key: `dev1/hc:${addrA}`,
    deviceId: "dev1",
    source: "hc",
    localId: addrA,
    harness: "antigravity",
    status: "done", // Calibrated by falseWorkingByAgent despite raw hc status="working"
    cwd: "/workspace/demo",
    isShell: false,
    updatedAt: Date.now(),
  };
  host.agents = [agentA];
  (host as unknown as { falseWorkingByAgent: Map<string, string> }).falseWorkingByAgent.set(agentA.key, "raw-sig-a");

  let overlayClosed = false;
  let pastedA = false;
  let retrySentA = false;
  let prePasteSnapshotsA = 0;
  const inputsA: string[] = [];
  const longPayload = Array.from({ length: 21 }, (_, i) => `step ${i + 1}: verify logs`).join("\n");

  (host.hc as unknown as { screens: unknown }).screens = {
    stop: () => {},
    paste: async (_a: string, _t: string, _c?: number, _r?: number, _e?: boolean, opts?: { verifyForeground?: () => Promise<void>; checkTarget?: () => void }) => {
      await opts?.verifyForeground?.();
      opts?.checkTarget?.();
      pastedA = true;
    },
    snapshot: async () => {
      if (!pastedA) {
        prePasteSnapshotsA += 1;
        return {
          text: overlayClosed
            ? [RULE, "> ", RULE, "Gemini 4 Neon · ctx · idle"].join("\n")
            : ["Swarm board · 2 workers", "Tab switch pane · Esc back"].join("\n"),
          ansi: "",
          cols: 120,
          rows: 40,
        };
      }
      return {
        text: retrySentA
          ? [RULE, "> ", RULE, "Gemini 4 Neon · ctx · idle"].join("\n")
          : [RULE, "> [Paste #1, +20 lines]", RULE, "Gemini 4 Neon · ctx · idle"].join("\n"),
        ansi: "",
        cols: 120,
        rows: 40,
      };
    },
    input: async (_a: string, data: string) => {
      inputsA.push(data);
      if (data === "\x1b") overlayClosed = true;
      if (data === "\r") retrySentA = true;
    },
  };

  const resA = await handlers["terminal.send"]!({ agent: agentA.key, text: longPayload, enter: true }, "phone");
  // Verify falseWorkingByAgent was cleared synchronously (proving enqueueSend had to snapshot calibratedStatus early!)
  assert.equal((host as unknown as { falseWorkingByAgent: Map<string, string> }).falseWorkingByAgent.has(agentA.key), false);
  const doneA = await waitForQueueTerminalEvent(queueEvents, resA.queueId);
  assert.equal(doneA.status, "sent");
  assert.equal(overlayClosed, true, "drainSendQueue must run dismissSubscreens even with checkTarget");
  assert.deepEqual(inputsA, ["\x1b", "\r"], "must close overlay via Esc then retry Enter once");
  assert.equal(prePasteSnapshotsA, 3, "beforeText must be reused from dismissSubscreens without extra pre-paste snapshot");

  // --- Scenario B: falseReviewBlocked demoted to "done", retries exhaust with positive pending_paste -> status="failed" ---
  const addrB = "t-host-b";
  const termB = makeManagedTerm(addrB, "antigravity", { statusState: "blocked" });
  host.hc.terminals.set(addrB, termB);
  host.hc["oneShot"] = async () => ({ result: termB });

  const agentB: Agent = {
    key: `dev1/hc:${addrB}`,
    deviceId: "dev1",
    source: "hc",
    localId: addrB,
    harness: "antigravity",
    status: "done", // Calibrated by falseReviewBlockedByAgent despite raw hc status="blocked"
    cwd: "/workspace/demo",
    isShell: false,
    updatedAt: Date.now(),
  };
  host.agents = [agentA, agentB];
  (host as unknown as { falseReviewBlockedByAgent: Map<string, string> }).falseReviewBlockedByAgent.set(agentB.key, "raw-sig-b");

  let pastedB = false;
  let retryCountB = 0;
  (host.hc as unknown as { screens: unknown }).screens = {
    stop: () => {},
    paste: async () => { pastedB = true; },
    snapshot: async () => ({
      text: !pastedB
        ? [RULE, "> ", RULE, "Gemini 4 Neon · ctx · idle"].join("\n")
        : [RULE, "> 始终卡在输入框的问题？", RULE, "Gemini 4 Neon · ctx · idle"].join("\n"),
      ansi: "",
      cols: 120,
      rows: 40,
    }),
    input: async (_a: string, data: string) => {
      if (data === "\r") retryCountB += 1;
    },
  };

  const resB = await handlers["terminal.send"]!({ agent: agentB.key, text: "始终卡在输入框的问题？", enter: true }, "phone");
  const doneB = await waitForQueueTerminalEvent(queueEvents, resB.queueId);
  assert.equal(retryCountB, 2, "must exhaust both guarded retries before failing");
  assert.equal(doneB.status, "failed", "positive pending_paste after final verify must emit failed, never sent");
  assert.equal(doneB.message, PASTE_ENTER_NOT_ACCEPTED_ERROR);

  // --- Scenario C: Positive "veto" (Secret detected) -> emits failed with 0 retries ---
  const addrC = "t-host-c";
  const termC = makeManagedTerm(addrC, "omp", { statusState: "idle" });
  host.hc.terminals.set(addrC, termC);
  host.hc["oneShot"] = async () => ({ result: termC });
  const agentC: Agent = {
    key: `dev1/hc:${addrC}`,
    deviceId: "dev1",
    source: "hc",
    localId: addrC,
    harness: "omp",
    status: "idle",
    cwd: "/workspace/demo",
    isShell: false,
    updatedAt: Date.now(),
  };
  host.agents = [agentA, agentB, agentC];

  let pastedC = false;
  let retriesC = 0;
  (host.hc as unknown as { screens: unknown }).screens = {
    stop: () => {},
    paste: async () => { pastedC = true; },
    snapshot: async () => ({
      text: !pastedC
        ? "π > Claude Opus 4.6\n╰─ "
        : "Secret detected in pasted text\nπ > Claude Opus 4.6\n╰─ [LOCK #1]",
      ansi: "",
      cols: 120,
      rows: 40,
    }),
    input: async (_a: string, data: string) => {
      if (data === "\r") retriesC += 1;
    },
  };

  const resC = await handlers["terminal.send"]!({ agent: agentC.key, text: "synthetic-token-payload-1234", enter: true }, "phone");
  const doneC = await waitForQueueTerminalEvent(queueEvents, resC.queueId);
  assert.equal(retriesC, 0, "veto modal must never trigger retry Enter");
  assert.equal(doneC.status, "failed", "positive veto must emit failed, never sent");
  assert.equal(doneC.message, PASTE_ENTER_NOT_ACCEPTED_ERROR);

  // --- Scenario D: Unrecognized screen ("unknown") -> emits sent (NO false failure!) ---
  const addrD = "t-host-d";
  const termD = makeManagedTerm(addrD, "omp", { statusState: "idle" });
  host.hc.terminals.set(addrD, termD);
  host.hc["oneShot"] = async () => ({ result: termD });
  const agentD: Agent = {
    key: `dev1/hc:${addrD}`,
    deviceId: "dev1",
    source: "hc",
    localId: addrD,
    harness: "omp",
    status: "idle",
    cwd: "/workspace/demo",
    isShell: false,
    updatedAt: Date.now(),
  };
  host.agents = [agentA, agentB, agentC, agentD];

  (host.hc as unknown as { screens: unknown }).screens = {
    stop: () => {},
    paste: async () => {},
    snapshot: async () => ({ text: "custom unframed output with no known composer", ansi: "", cols: 120, rows: 40 }),
    input: async () => { throw new Error("unexpected input on unknown screen"); },
  };

  const resD = await handlers["terminal.send"]!({ agent: agentD.key, text: "普通消息", enter: true }, "phone");
  const doneD = await waitForQueueTerminalEvent(queueEvents, resD.queueId);
  assert.equal(doneD.status, "sent", '"unknown" verification status must succeed without false failure');
});
