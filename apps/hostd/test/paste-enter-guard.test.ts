import assert from "node:assert/strict";
import test from "node:test";
import { detectScreenInteraction, endsInPanel, HcAdapter, isInteractiveApprovalOrQuestion } from "../src/hc.ts";
import { confirmPasteSubmitted, inspectPasteSubmitScreen, shouldVerifyPasteSubmit } from "../src/pasteEnterGuard.ts";

const RULE = "────────────────────────────────────────";

test("shouldVerifyPasteSubmit skips shells, working/blocked/unknown states, empty text, verifyForeground callers, and single-line slash commands", () => {
  assert.equal(shouldVerifyPasteSubmit({ enter: true, text: "请帮我排查这个报错", status: "idle", hasVerifyForeground: false, isShell: false }), true);
  assert.equal(shouldVerifyPasteSubmit({ enter: true, text: "继续", status: "done", hasVerifyForeground: false, isShell: false }), true);
  assert.equal(shouldVerifyPasteSubmit({ enter: false, text: "hello", status: "idle", hasVerifyForeground: false, isShell: false }), false);
  assert.equal(shouldVerifyPasteSubmit({ enter: true, text: "hello", status: "working", hasVerifyForeground: false, isShell: false }), false);
  assert.equal(shouldVerifyPasteSubmit({ enter: true, text: "hello", status: "blocked", hasVerifyForeground: false, isShell: false }), false);
  assert.equal(shouldVerifyPasteSubmit({ enter: true, text: "hello", status: "unknown", hasVerifyForeground: false, isShell: false }), false);
  assert.equal(shouldVerifyPasteSubmit({ enter: true, text: "hello", status: "idle", hasVerifyForeground: true, isShell: false }), false);
  assert.equal(shouldVerifyPasteSubmit({ enter: true, text: "hello", status: "idle", hasVerifyForeground: false, isShell: true }), false);
  assert.equal(shouldVerifyPasteSubmit({ enter: true, text: "   ", status: "idle", hasVerifyForeground: false, isShell: false }), false);
  assert.equal(shouldVerifyPasteSubmit({ enter: true, text: "/new", status: "idle", hasVerifyForeground: false, isShell: false }), false);
  assert.equal(shouldVerifyPasteSubmit({ enter: true, text: "/model sonnet", status: "idle", hasVerifyForeground: false, isShell: false }), false);
  assert.equal(shouldVerifyPasteSubmit({ enter: true, text: "/swarm\n1. check logs\n2. fix bug", status: "idle", hasVerifyForeground: false, isShell: false }), true);
});

test("inspectPasteSubmitScreen detects unsubmitted framed, multi-line numbered, unframed, and collapsed paste drafts", () => {
  const detectors = {
    detectInteraction: (s: string) => Boolean(detectScreenInteraction(s, { harness: "antigravity" })),
    isApprovalOrQuestion: isInteractiveApprovalOrQuestion,
    endsInPanel,
  };

  // Framed single-line prompt still sitting in Antigravity composer
  const framedSingle = [
    RULE,
    "> 请分析这个崩溃堆栈并给出最小修复方案",
    RULE,
    "Gemini 4 Neon · ctx · idle",
  ].join("\n");
  assert.equal(inspectPasteSubmitScreen(framedSingle, "请分析这个崩溃堆栈并给出最小修复方案", detectors), "pending_paste");

  // Multi-line pasted numbered list (> 4 inner lines) in framed composer
  const numbered = [
    "排查步骤如下：",
    "1. 检查日志里是否有报错",
    "2. 确认环境变量是否正确",
    "3. 重启服务后再次复现",
    "4. 给出修复方案",
    "5. 补充回归测试",
  ].join("\n");
  const framedMulti = [RULE, "> 排查步骤如下：", "1. 检查日志里是否有报错", "2. 确认环境变量是否正确", "3. 重启服务后再次复现", "4. 给出修复方案", "5. 补充回归测试", RULE, "ctx · idle"].join("\n");
  assert.equal(inspectPasteSubmitScreen(framedMulti, numbered, detectors), "pending_paste");

  // Unframed Codex-style composer with footer
  const unframed = [
    "› Review the diff and flag regressions",
    "? for shortcuts",
  ].join("\n");
  assert.equal(inspectPasteSubmitScreen(unframed, "Review the diff and flag regressions", detectors), "pending_paste");

  // Collapsed paste placeholder (new, not in beforeText)
  const longText = "line\n".repeat(30);
  const collapsed = [RULE, "> [Pasted text #1 +29 lines]", RULE, "? for shortcuts"].join("\n");
  assert.equal(inspectPasteSubmitScreen(collapsed, longText, { ...detectors, beforeText: `${RULE}\n> \n${RULE}\n? for shortcuts` }), "pending_paste");
  assert.equal(inspectPasteSubmitScreen(collapsed, longText, { ...detectors, beforeText: collapsed }), "unknown");

  // Empty composer / placeholder / unrelated draft / active working state
  assert.equal(inspectPasteSubmitScreen([RULE, "> ", RULE, "ctx · idle"].join("\n"), "hello world", detectors), "empty");
  assert.equal(inspectPasteSubmitScreen([RULE, "> Ask anything", RULE, "ctx · idle"].join("\n"), "hello world", detectors), "empty");
  assert.equal(inspectPasteSubmitScreen([RULE, "> completely different draft", RULE, "ctx · idle"].join("\n"), "hello world", detectors), "unknown");
  assert.equal(inspectPasteSubmitScreen([RULE, "> ", RULE, "esc to interrupt"].join("\n"), "hello world", detectors), "working");
});

test("inspectPasteSubmitScreen strictly vetoes approval, permission, trust, panel, and omp Secret detected modals", () => {
  const detectors = {
    detectInteraction: (s: string) => Boolean(detectScreenInteraction(s, { harness: "omp" })),
    isApprovalOrQuestion: isInteractiveApprovalOrQuestion,
    endsInPanel,
  };

  assert.equal(
    inspectPasteSubmitScreen(
      ["Secret detected in pasted text", RULE, "> [LOCK #1]", RULE, "press enter to confirm"].join("\n"),
      "token-value-1234567890",
      detectors,
    ),
    "veto",
  );
  assert.equal(
    inspectPasteSubmitScreen(
      ["Do you want to proceed?", "❯ 1. Yes", "  2. No"].join("\n"),
      "Yes",
      detectors,
    ),
    "veto",
  );
  assert.equal(
    inspectPasteSubmitScreen(
      ["Do you trust the files in this folder?", RULE, "> hello", RULE, "? for shortcuts"].join("\n"),
      "hello",
      detectors,
    ),
    "veto",
  );
});

test("confirmPasteSubmitted retries Enter only while unsubmitted in idle composer and stops once cleared or vetoed", async () => {
  const frames = [
    [RULE, "> pasted after /new", RULE, "ctx · idle"].join("\n"),
    [RULE, "> ", RULE, "ctx · idle"].join("\n"),
  ];
  let idx = 0;
  let enters = 0;
  const res = await confirmPasteSubmitted({
    text: "pasted after /new",
    retryDelaysMs: [0, 0],
    sleep: async () => {},
    canContinue: () => true,
    snapshot: async () => frames[idx++] ?? null,
    sendEnter: async () => { enters += 1; },
  });
  assert.equal(res.status, "empty");
  assert.equal(res.retries, 1);
  assert.equal(enters, 1);

  let vetoEnters = 0;
  const vetoRes = await confirmPasteSubmitted({
    text: "pasted secret",
    retryDelaysMs: [0, 0],
    sleep: async () => {},
    canContinue: () => true,
    snapshot: async () => ["Secret detected", RULE, "> [LOCK #1]", RULE, "ctx · idle"].join("\n"),
    sendEnter: async () => { vetoEnters += 1; },
  });
  assert.equal(vetoRes.status, "veto");
  assert.equal(vetoRes.retries, 0);
  assert.equal(vetoEnters, 0);

  let stoppedEnters = 0;
  let checks = 0;
  const stopRes = await confirmPasteSubmitted({
    text: "pasted prompt",
    retryDelaysMs: [0, 0],
    sleep: async () => {},
    canContinue: () => ++checks < 2,
    snapshot: async () => [RULE, "> pasted prompt", RULE, "ctx · idle"].join("\n"),
    sendEnter: async () => { stoppedEnters += 1; },
  });
  assert.equal(stopRes.status, "stopped");
  assert.equal(stoppedEnters, 0);
});

test("HcAdapter.send retries raw Enter once when pasted text stays unsubmitted and never replays paste fallback on verify errors", async () => {
  const hc = new HcAdapter("hc");
  hc.terminals.set("t1", {
    address: "t1",
    state: "live",
    pid: 100,
    created_ms: 1,
    cols: 120,
    rows: 40,
    foreground: { pid: 200, argv: ["antigravity"] },
    status: { app: "antigravity", state: "idle" },
  });

  const events: string[] = [];
  let pasted = false;
  let postPasteSnap = 0;
  const fakeScreens = {
    paste: async (_addr: string, text: string, _c?: number, _r?: number, enter?: boolean) => {
      events.push(`paste:${enter}:${text}`);
      pasted = true;
    },
    snapshot: async () => ({
      text: !pasted
        ? [RULE, "> ", RULE, "Gemini · ctx · idle"].join("\n")
        : postPasteSnap++ === 0
          ? [RULE, "> 粘贴的正文内容", RULE, "Gemini · ctx · idle"].join("\n")
          : [RULE, "> ", RULE, "Gemini · ctx · idle"].join("\n"),
      ansi: "",
      cols: 120,
      rows: 40,
    }),
    input: async (_addr: string, data: string) => {
      events.push(`input:${JSON.stringify(data)}`);
    },
  };
  (hc as unknown as { screens: typeof fakeScreens }).screens = fakeScreens;

  await hc.send("t1", "粘贴的正文内容", true, { harness: "antigravity" });
  assert.deepEqual(events, ["paste:true:粘贴的正文内容", 'input:"\\r"']);

  // Snapshot error after paste must resolve cleanly without replaying `hc send --force` or retrying Enter.
  const errEvents: string[] = [];
  let errPasted = false;
  (hc as unknown as { screens: typeof fakeScreens }).screens = {
    paste: async (_addr: string, text: string, _c?: number, _r?: number, enter?: boolean) => {
      errEvents.push(`paste:${enter}:${text}`);
      errPasted = true;
    },
    snapshot: async () => {
      if (errPasted) throw new Error("snapshot closed");
      return { text: [RULE, "> ", RULE, "Gemini · ctx · idle"].join("\n"), ansi: "", cols: 120, rows: 40 };
    },
    input: async (_addr: string, data: string) => {
      errEvents.push(`input:${JSON.stringify(data)}`);
    },
  };
  await hc.send("t1", "另一条粘贴内容", true, { harness: "antigravity" });
  assert.deepEqual(errEvents, ["paste:true:另一条粘贴内容"]);

  // Status flipping to working before re-check must emit zero extra Enter presses.
  const workEvents: string[] = [];
  (hc as unknown as { screens: typeof fakeScreens }).screens = {
    paste: async (_addr: string, text: string, _c?: number, _r?: number, enter?: boolean) => {
      workEvents.push(`paste:${enter}:${text}`);
      const term = hc.terminals.get("t1");
      if (term) term.status = { app: "antigravity", state: "working" };
    },
    snapshot: async () => ({
      text: [RULE, "> 触发运行的消息", RULE, "Gemini · ctx · idle"].join("\n"),
      ansi: "",
      cols: 120,
      rows: 40,
    }),
    input: async (_addr: string, data: string) => {
      workEvents.push(`input:${JSON.stringify(data)}`);
    },
  };
  await hc.send("t1", "触发运行的消息", true, { harness: "antigravity" });
  assert.deepEqual(workEvents, ["paste:true:触发运行的消息"]);
});
