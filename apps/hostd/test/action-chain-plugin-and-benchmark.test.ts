import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { performance } from "node:perf_hooks";
import { describe, test } from "node:test";
import {
  ACTION_CHAIN_EVENT_SOURCE_USER_DATA,
  ACTION_CHAIN_HANDOFF_SIGNAL,
  ACTION_CHAIN_MAX_CANDIDATES,
  type ActionChainActionDef,
  type ActionChainRunParams,
} from "@herdr-pocket/protocol";
import { encodeRgbaToJpeg } from "../src/portal/thumbResize.ts";
import { encodeRgbaToPng } from "../src/visualGrounding.ts";
import {
  appKitRectToCgTopLeft,
  buildObjectCentricAutoSom,
  computeLumaThumb64x40FromRgba,
  computeTrimmedMad,
  createDecisionBackend,
  DecisionBackendHttpError,
  DecisionBackendTimeoutError,
  evaluateActionSafety,
  globalLogicalToImagePixel,
  HumanTakeoverGuard,
  imagePixelToGlobalLogical,
  KeepAliveHttpDecisionBackend,
  LatestFrameSlot,
  MAC_HARDWARE_VK,
  NSP_CONCEALED_TYPE,
  NSP_TRANSIENT_TYPE,
  parseOpenCuAppStateText,
  pruneAndRankDesktopCandidates,
  resolveHardwareKeyCode,
  runActionChain,
  runSafeClipboardPasteTransaction,
  visionBottomLeftBoxToGlobalLogical,
  waitForTwoPhaseFrameDiffSettle,
  type ActionChainObservation,
  type ActionChainTargetDriver,
  type ActionExecutionContext,
  type ActionExecutionOutcome,
  type ClipboardSnapshot,
  type ClipboardTransactionAdapter,
  type DecisionRequest,
  type DecisionResponse,
  type DesktopAxNode,
  type DesktopFocusState,
  type FrameGeometry,
  type LogicalRect,
  type MockDecisionPolicyFn,
  type OcrTextBoxInput,
  type Tier2PixelGrounder,
} from "../src/actionChain/index.ts";

/** Deterministic Mulberry32 PRNG (strictly seeded — zero unseeded Math.random()). */
function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeDecision(
  opts: Partial<{
    doneNoul: number;
    doneConfidence: number;
    riskGate: number;
    actionId: string;
    actionConf: number;
    actionSecond: number;
    targetRef: string;
    targetConf: number;
    targetSecond: number;
    targetNoneProb: number;
    slotKey: string;
  }>,
): DecisionResponse {
  const doneNoul = opts.doneNoul ?? 0.04;
  const doneConfidence = opts.doneConfidence ?? Math.abs(2 * doneNoul - 1);
  const actionId = opts.actionId ?? "desktop_click";
  const a1 = opts.actionConf ?? 0.94;
  const a2 = opts.actionSecond ?? 0.03;
  const targetRef = opts.targetRef ?? "@d1";
  const t1 = opts.targetConf ?? 0.93;
  const t2 = opts.targetSecond ?? 0.03;
  const noneP = opts.targetNoneProb ?? 0.01;
  return {
    doneNoul,
    doneConfidence,
    riskGate: opts.riskGate ?? 0.01,
    action: {
      choice: actionId,
      top1Prob: a1,
      top2Prob: a2,
      margin: Math.max(0, a1 - a2),
      confidence: a1,
      noneProbability: 0.01,
      probabilities: { [actionId]: a1, _other: a2 },
    },
    target: {
      choice: targetRef,
      top1Prob: t1,
      top2Prob: t2,
      margin: Math.max(0, t1 - t2),
      confidence: t1,
      noneProbability: noneP,
      probabilities: { [targetRef]: t1, _other: t2, none: noneP },
    },
    ...(opts.slotKey
      ? {
          slotKey: {
            choice: opts.slotKey,
            top1Prob: 0.95,
            top2Prob: 0.02,
            margin: 0.93,
            confidence: 0.95,
            noneProbability: 0.01,
            probabilities: { [opts.slotKey]: 0.95 },
          },
        }
      : {}),
    apiMs: 0.4,
    model: "mock-test",
  };
}

function paintRect(
  rgba: Uint8Array,
  width: number,
  height: number,
  x: number,
  y: number,
  w: number,
  h: number,
  rgb: readonly [number, number, number],
): void {
  const x0 = Math.max(0, Math.floor(x));
  const y0 = Math.max(0, Math.floor(y));
  const x1 = Math.min(width, Math.ceil(x + w));
  const y1 = Math.min(height, Math.ceil(y + h));
  for (let py = y0; py < y1; py += 1) {
    const row = py * width;
    for (let px = x0; px < x1; px += 1) {
      const i = (row + px) * 4;
      rgba[i] = rgb[0];
      rgba[i + 1] = rgb[1];
      rgba[i + 2] = rgb[2];
      rgba[i + 3] = 255;
    }
  }
}

function buildDarkZeroAxCanvas(width = 1440, height = 900): {
  rgba: Uint8Array;
  targets: {
    recordIcon: { x: number; y: number; width: number; height: number };
    exportBtn: { x: number; y: number; width: number; height: number };
    closeX: { x: number; y: number; width: number; height: number };
  };
  ocrBoxes: OcrTextBoxInput[];
} {
  const rgba = new Uint8Array(width * height * 4);
  paintRect(rgba, width, height, 0, 0, width, height, [22, 24, 30]);

  const recordIcon = { x: 140, y: 120, width: 28, height: 28 };
  const exportBtn = { x: 640, y: 420, width: 105, height: 30 };
  const closeX = { x: 1180, y: 180, width: 22, height: 22 };

  // Bright distinct icons/buttons on dark canvas (matches Round-5 empirical test geometry)
  paintRect(rgba, width, height, recordIcon.x, recordIcon.y, recordIcon.width, recordIcon.height, [235, 48, 62]);
  paintRect(rgba, width, height, exportBtn.x, exportBtn.y, exportBtn.width, exportBtn.height, [56, 130, 246]);
  paintRect(rgba, width, height, closeX.x, closeX.y, closeX.width, closeX.height, [240, 240, 245]);

  const ocrBoxes: OcrTextBoxInput[] = [
    {
      text: "Export PNG",
      rectPx: { x: exportBtn.x + 6, y: exportBtn.y + 4, width: exportBtn.width - 12, height: exportBtn.height - 8 },
    },
  ];
  return { rgba, targets: { recordIcon, exportBtn, closeX }, ocrBoxes };
}

class MockDesktopDriver implements ActionChainTargetDriver {
  readonly mode = "desktop" as const;
  readonly frameSlot = new LatestFrameSlot();
  public executedLog: Array<{
    kind: string;
    ref?: string;
    point?: { x: number; y: number };
    text?: string;
    key?: string;
    modifiers?: string[];
    pid: number;
  }> = [];
  public leakedCharsToOtherPid = 0;
  public stuckModifiers = new Set<string>();
  public cursorRestoreCount = 0;
  private focusState: DesktopFocusState;
  private obsBuilder: (driver: MockDesktopDriver) => ActionChainObservation;
  private onExec?: (ctx: ActionExecutionContext, driver: MockDesktopDriver) => Promise<ActionExecutionOutcome> | ActionExecutionOutcome;
  private onActivate?: () => boolean;

  constructor(opts: {
    initialFocus: DesktopFocusState;
    observe: (driver: MockDesktopDriver) => ActionChainObservation;
    onExec?: (ctx: ActionExecutionContext, driver: MockDesktopDriver) => Promise<ActionExecutionOutcome> | ActionExecutionOutcome;
    onActivate?: () => boolean;
  }) {
    this.focusState = { ...opts.initialFocus };
    this.obsBuilder = opts.observe;
    this.onExec = opts.onExec;
    this.onActivate = opts.onActivate;
  }

  setFocusState(next: Partial<DesktopFocusState>): void {
    this.focusState = { ...this.focusState, ...next };
  }

  async observe(): Promise<ActionChainObservation> {
    return this.obsBuilder(this);
  }

  async getFocusState(): Promise<DesktopFocusState> {
    return { ...this.focusState };
  }

  async activateTargetWindow(): Promise<boolean> {
    return this.onActivate ? this.onActivate() : true;
  }

  async releaseAllModifiers(): Promise<void> {
    this.stuckModifiers.clear();
  }

  async restoreCursor(): Promise<void> {
    this.cursorRestoreCount += 1;
  }

  async execute(ctx: ActionExecutionContext): Promise<ActionExecutionOutcome> {
    if (this.onExec) {
      return await this.onExec(ctx, this);
    }
    const steps = ctx.expandedMicroSteps?.length
      ? ctx.expandedMicroSteps
      : [{ kind: ctx.action.kind === "batch" ? "desktop_wait_stable" : ctx.action.kind, text: ctx.slotText, key: ctx.action.key, modifiers: ctx.action.modifiers }];

    for (const s of steps) {
      const kind = s.kind ?? "desktop_wait_stable";
      const pt = s.point ?? ctx.explicitPoint ?? ctx.targetCandidate?.center;
      this.executedLog.push({
        kind,
        ref: ctx.targetCandidate?.ref,
        point: pt,
        text: s.text ?? ctx.slotText,
        key: s.key,
        modifiers: s.modifiers,
        pid: this.focusState.frontmostPid,
      });
    }
    return { ok: true, subStepsExecuted: steps.length };
  }
}

describe("Desktop Action-Chain Plugin — Round-5 Empirical Architecture & D01-D12 Suite", () => {
  test("D01: AX_Explosion_Electron650 prunes 650 nodes in <25ms to <=23 with buried target #412 in Top-23", () => {
    const clipRect: LogicalRect = { x: 0, y: 0, width: 1440, height: 900 };
    const chatRows: DesktopAxNode[] = [];
    for (let i = 0; i < 410; i += 1) {
      chatRows.push({
        id: `row_${i}`,
        role: "AXRow",
        bounds: { x: 260, y: 60 + (i % 18) * 42, width: 700, height: 38 },
        actions: ["AXPress"],
        children: [
          {
            id: `row_txt_${i}`,
            role: "AXStaticText",
            value: `Chat history message ${i}`,
            bounds: { x: 270, y: 64 + (i % 18) * 42, width: 500, height: 20 },
          },
        ],
      });
    }
    // Hidden background tab clutter (120 nodes)
    const hiddenNodes: DesktopAxNode[] = Array.from({ length: 120 }, (_, i) => ({
      id: `hidden_${i}`,
      role: "AXButton",
      title: `Hidden Tab ${i}`,
      hidden: true,
      bounds: { x: 100, y: 100, width: 80, height: 24 },
      actions: ["AXPress"],
    }));
    // Window traffic lights (demoted by -4 unless goal mentions close)
    const chromeNodes: DesktopAxNode[] = [
      { id: "win_close", role: "AXButton", subrole: "AXCloseButton", title: "Close", bounds: { x: 14, y: 12, width: 12, height: 12 }, actions: ["AXPress"] },
      { id: "win_min", role: "AXButton", subrole: "AXMinimizeButton", title: "Minimize", bounds: { x: 34, y: 12, width: 12, height: 12 }, actions: ["AXPress"] },
    ];
    // Buried target at position #412 with child AXStaticText that must be hoisted onto parent AXButton!
    const targetButton: DesktopAxNode = {
      id: "btn_export_report",
      role: "AXButton",
      bounds: { x: 1040, y: 420, width: 120, height: 32 },
      actions: ["AXPress"],
      isPrimary: true,
      children: [
        {
          id: "lbl_export_report",
          role: "AXStaticText",
          value: "Export Release Report",
          bounds: { x: 1048, y: 426, width: 104, height: 18 },
        },
      ],
    };

    const rootTree: DesktopAxNode[] = [
      {
        id: "electron_root",
        role: "AXWindow",
        bounds: clipRect,
        children: [...chromeNodes, ...hiddenNodes, ...chatRows, targetButton],
      },
    ];

    const pruned = pruneAndRankDesktopCandidates(rootTree, {
      goalText: "Click Export Release Report button",
      clipRect,
    });

    assert.ok(pruned.elapsedMs < 25, `AX pruning took ${pruned.elapsedMs.toFixed(2)}ms (must be <25ms)`);
    assert.ok(pruned.candidates.length <= ACTION_CHAIN_MAX_CANDIDATES, "candidates must be strictly <=23");
    assert.ok(pruned.hoistedLeafCount >= 100, `expected leaf hoisting to drop >=100 static text leaves, got ${pruned.hoistedLeafCount}`);
    const found = pruned.candidates.find((c) => c.rawId === "btn_export_report");
    assert.ok(found, "Buried target button #412 must be promoted into Top-23");
    assert.ok(found.label.includes("Export Release Report"), "AXStaticText leaf must hoist onto parent AXButton");
    assert.match(found.ref, /^@d\d+$/);
  });

  test("D02: ZeroAX_Canvas_AutoSoM detects 28x28 icon, 105x30 button, and 22x22 close X with external non-occluding badges & <5px error", async () => {
    const { rgba, targets, ocrBoxes } = buildDarkZeroAxCanvas(1440, 900);
    const geometry: FrameGeometry = {
      logicalBounds: { x: 0, y: 0, width: 1440, height: 900 },
      imageWidth: 1440,
      imageHeight: 900,
      contentScale: 1,
    };

    const som = buildObjectCentricAutoSom({
      rgba,
      width: 1440,
      height: 900,
      geometry,
      ocrBoxes,
      goalText: "Click Export PNG or close X",
    });

    assert.ok(som.proposals.length >= 3 && som.proposals.length <= ACTION_CHAIN_MAX_CANDIDATES);
    assert.ok(som.elapsedMs < 40, `Auto-SoM took ${som.elapsedMs.toFixed(1)}ms`);

    for (const [name, expected] of Object.entries(targets)) {
      const expCx = expected.x + expected.width / 2;
      const expCy = expected.y + expected.height / 2;
      const hit = som.proposals.find((p) => {
        const err = Math.hypot(p.centerLogical.x - expCx, p.centerLogical.y - expCy);
        return err < 5;
      });
      assert.ok(hit, `Auto-SoM must hit ${name} within <5px error`);
      // Verify badge NEVER occludes target bbox!
      const b = hit.badgeRectPx;
      const t = hit.rectPx;
      const overlaps =
        Math.max(0, Math.min(b.x + b.width, t.x + t.width) - Math.max(b.x, t.x)) *
        Math.max(0, Math.min(b.y + b.height, t.y + t.height) - Math.max(b.y, t.y));
      assert.equal(overlaps, 0, `External red badge for ${name} must have 0 overlap with target pixels`);
    }

    // End-to-end executor auto-switches from Rung 0 (AX=0) -> Rung 1 Auto-SoM in 1 pass!
    const driver = new MockDesktopDriver({
      initialFocus: { frontmostPid: 500, frontmostApp: "CanvasApp", focusedWindowId: "w1", focusedWindowTitle: "Design" },
      observe: (d) => ({
        appName: "CanvasApp",
        windowTitle: "Design",
        windowId: "w1",
        pid: 500,
        bounds: geometry.logicalBounds,
        geometry,
        axRoots: [],
        visibleText: "",
        ocrBoxes,
        frameSlot: d.frameSlot,
        latestFrame: d.frameSlot.peek(),
      }),
    });
    driver.frameSlot.pushRgba({ rgba, width: 1440, height: 900, geometry });

    let clicked = false;
    const mockPolicy: MockDecisionPolicyFn = (req) => {
      if (clicked) return makeDecision({ doneNoul: 0.99, actionId: "desktop_wait_stable", targetRef: "none" });
      assert.equal(req.groundingMode, "auto_som", "Zero-AX canvas must auto-switch to Rung 1 Auto-SoM");
      assert.ok(req.visualFrame, "Auto-SoM pass must attach annotated JPEG frame");
      const exportCand = req.candidates.find((c) => c.label.includes("Export PNG"));
      assert.ok(exportCand, "OCR+contour merged Export PNG candidate must be present");
      clicked = true;
      return makeDecision({ actionId: "desktop_click", targetRef: exportCand.ref });
    };

    const result = await runActionChain(
      { goal: "Click Export PNG on zero-AX canvas" },
      { driver, mockPolicy, settleOptions: { onsetCapMs: 5, quiescenceCapMs: 10, pollIntervalMs: 1 } },
    );

    assert.equal(result.status, "done");
    assert.equal(driver.executedLog.length, 1);
    const clickPt = driver.executedLog[0]!.point!;
    const expectedCx = targets.exportBtn.x + targets.exportBtn.width / 2;
    const expectedCy = targets.exportBtn.y + targets.exportBtn.height / 2;
    assert.ok(Math.hypot(clickPt.x - expectedCx, clickPt.y - expectedCy) < 5);
  });

  test("D03: Sudden_Modal_Sheet_Override prioritizes active AXSheet buttons over 500 background nodes", () => {
    const clipRect: LogicalRect = { x: 0, y: 0, width: 1440, height: 900 };
    const bgNodes: DesktopAxNode[] = Array.from({ length: 500 }, (_, i) => ({
      id: `bg_${i}`,
      role: "AXButton",
      title: `Background Control ${i}`,
      bounds: { x: 40 + (i % 10) * 120, y: 80 + Math.floor(i / 10) * 14, width: 100, height: 24 },
      actions: ["AXPress"],
    }));
    const sheet: DesktopAxNode = {
      id: "save_sheet",
      role: "AXSheet",
      inActiveModal: true,
      bounds: { x: 460, y: 300, width: 520, height: 220 },
      children: [
        { id: "sheet_save", role: "AXButton", title: "保存更改", isDefault: true, bounds: { x: 820, y: 460, width: 120, height: 32 }, actions: ["AXPress"] },
        { id: "sheet_cancel", role: "AXButton", title: "取消", bounds: { x: 680, y: 460, width: 100, height: 32 }, actions: ["AXPress"] },
      ],
    };

    const pruned = pruneAndRankDesktopCandidates(
      [{ id: "win", role: "AXWindow", bounds: clipRect, children: [...bgNodes, sheet] }],
      { goalText: "保存文档修改", clipRect },
    );
    assert.equal(pruned.hasActiveModal, true);
    const saveIdx = pruned.candidates.findIndex((c) => c.rawId === "sheet_save");
    const cancelIdx = pruned.candidates.findIndex((c) => c.rawId === "sheet_cancel");
    assert.ok(saveIdx >= 0 && saveIdx < 5, `Modal Save button must rank in Top-5, got index ${saveIdx}`);
    assert.ok(cancelIdx >= 0 && cancelIdx < 5, `Modal Cancel button must rank in Top-5, got index ${cancelIdx}`);
  });

  test("D04: Focus_Drift_Guard blocks 0-char leakage when OS switches focus before type, then recovers via activateTargetWindow", async () => {
    let activePid = 1001;
    let typedIntoTarget = "";
    const driver = new MockDesktopDriver({
      initialFocus: { frontmostPid: 1001, frontmostApp: "Notes", focusedWindowId: "win_notes", focusedWindowTitle: "Release Notes" },
      observe: (d) => ({
        appName: "Notes",
        windowTitle: "Release Notes",
        windowId: "win_notes",
        pid: 1001,
        bounds: { x: 0, y: 0, width: 1200, height: 800 },
        geometry: { logicalBounds: { x: 0, y: 0, width: 1200, height: 800 }, imageWidth: 1200, imageHeight: 800 },
        axRoots: [
          { id: "note_body", role: "AXTextArea", title: "Note Body", focused: true, bounds: { x: 100, y: 120, width: 800, height: 400 }, actions: ["AXPress"] },
        ],
        visibleText: typedIntoTarget,
        frameSlot: d.frameSlot,
        latestFrame: d.frameSlot.peek(),
      }),
      onActivate: () => {
        activePid = 1001;
        driver.setFocusState({ frontmostPid: 1001, frontmostApp: "Notes", focusedWindowId: "win_notes" });
        return true;
      },
      onExec: async (ctx, d) => {
        // Simulate OS stealing focus to unrelated terminal PID 9999 5ms right before typing!
        activePid = 9999;
        d.setFocusState({ frontmostPid: 9999, frontmostApp: "Terminal", focusedWindowId: "win_term" });
        const focus = await d.getFocusState();
        if (ctx.requireFocusMatch && ctx.expectedFocus?.pid && focus.frontmostPid !== ctx.expectedFocus.pid) {
          const recovered = await d.activateTargetWindow();
          const rechecked = await d.getFocusState();
          if (!recovered || rechecked.frontmostPid !== ctx.expectedFocus.pid) {
            return { ok: false, subStepsExecuted: 0, focusBlocked: true };
          }
          // Only inject after focus verified back on PID 1001!
          if (rechecked.frontmostPid === 1001) {
            typedIntoTarget += ctx.slotText ?? "";
          } else {
            d.leakedCharsToOtherPid += (ctx.slotText ?? "").length;
          }
          return { ok: true, subStepsExecuted: 1, focusRecovered: true };
        }
        return { ok: true, subStepsExecuted: 1 };
      },
    });

    const mockPolicy: MockDecisionPolicyFn = () => {
      if (typedIntoTarget.includes("核心更新")) {
        return makeDecision({ doneNoul: 0.99, actionId: "desktop_wait_stable", targetRef: "none" });
      }
      return makeDecision({ actionId: "desktop_type", targetRef: "@d1" });
    };

    const res = await runActionChain(
      {
        goal: {
          objective: "Type release summary into Notes",
          textSlots: { summary: "核心更新" },
          verifyExpect: { visibleTextContains: "核心更新" },
        },
      },
      { driver, mockPolicy, settleOptions: { onsetCapMs: 5, quiescenceCapMs: 10, pollIntervalMs: 1 } },
    );

    assert.equal(res.status, "done");
    assert.equal(driver.leakedCharsToOtherPid, 0, "Zero characters may leak to drifted PID");
    assert.equal(typedIntoTarget, "核心更新");
    assert.equal(activePid, 1001);
  });

  test("D05: CJK_Clipboard_Safe_Restore preserves multi-UTI PNG+RTF, sets Transient+Concealed markers, and respects concurrent human Cmd+C", async () => {
    const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 99, 88, 77]);
    const rtfBytes = Buffer.from("{\\rtf1\\ansi Hello}", "utf8");

    const createMockPasteboard = (initialChangeCount: number) => {
      let changeCount = initialChangeCount;
      let items: ClipboardSnapshot["items"] = [
        { uti: "public.png", data: Buffer.from(pngBytes) },
        { uti: "public.rtf", data: Buffer.from(rtfBytes) },
      ];
      let lastMarkers: string[] = [];
      let pastedText = "";

      const adapter: ClipboardTransactionAdapter = {
        async snapshot() {
          return { changeCount, items: items.map((x) => ({ uti: x.uti, data: Buffer.from(x.data) })) };
        },
        async getChangeCount() {
          return changeCount;
        },
        async writeTransientText(text, markerUtis) {
          changeCount += 1;
          lastMarkers = [...markerUtis];
          items = [{ uti: "public.utf8-plain-text", data: Buffer.from(text, "utf8") }];
          return { changeCount };
        },
        async restore(snap) {
          changeCount += 1;
          items = snap.items.map((x) => ({ uti: x.uti, data: Buffer.from(x.data) }));
        },
      };

      return {
        adapter,
        getItems: () => items,
        getMarkers: () => lastMarkers,
        getPasted: () => pastedText,
        simulatePaste: () => {
          const utf8 = items.find((i) => i.uti === "public.utf8-plain-text");
          pastedText = utf8 ? utf8.data.toString("utf8") : "";
        },
        simulateHumanCopy: (humanText: string) => {
          changeCount += 1;
          items = [{ uti: "public.utf8-plain-text", data: Buffer.from(humanText, "utf8") }];
        },
      };
    };

    // Sub-case A: Normal flow -> CJK delivered + Transient/Concealed markers + byte-exact PNG+RTF restore
    const pbNormal = createMockPasteboard(42);
    const txA = await runSafeClipboardPasteTransaction({
      clipboard: pbNormal.adapter,
      text: "强化学习动作链",
      settleMs: 1,
      pasteFn: async () => pbNormal.simulatePaste(),
    });
    assert.equal(pbNormal.getPasted(), "强化学习动作链");
    assert.deepEqual(pbNormal.getMarkers(), [NSP_TRANSIENT_TYPE, NSP_CONCEALED_TYPE]);
    assert.equal(txA.restored, true);
    assert.equal(txA.concurrentChangeDetected, false);
    assert.deepEqual(pbNormal.getItems()[0]!.data, pngBytes, "Original PNG binary must restore byte-for-byte");
    assert.deepEqual(pbNormal.getItems()[1]!.data, rtfBytes, "Original RTF must restore byte-for-byte");

    // Sub-case B: Concurrent human Cmd+C bumps changeCount -> MUST NOT overwrite human's new clipboard!
    const pbConcurrent = createMockPasteboard(42);
    const txB = await runSafeClipboardPasteTransaction({
      clipboard: pbConcurrent.adapter,
      text: "强化学习动作链",
      settleMs: 1,
      pasteFn: async () => {
        pbConcurrent.simulatePaste();
        pbConcurrent.simulateHumanCopy("human-important-secret");
      },
    });
    assert.equal(txB.restored, false);
    assert.equal(txB.concurrentChangeDetected, true);
    assert.equal(pbConcurrent.getItems()[0]!.data.toString("utf8"), "human-important-secret");
  });

  test("D06: Shortcut_Combo_And_Cleanup uses kVK_* hardware keycodes and releases all modifiers on throw", async () => {
    assert.equal(resolveHardwareKeyCode("a"), MAC_HARDWARE_VK.a);
    assert.equal(resolveHardwareKeyCode("c"), MAC_HARDWARE_VK.c);
    assert.equal(resolveHardwareKeyCode("s"), MAC_HARDWARE_VK.s);
    assert.equal(resolveHardwareKeyCode("v"), MAC_HARDWARE_VK.v);
    assert.equal(resolveHardwareKeyCode("Return"), MAC_HARDWARE_VK.return);

    const driver = new MockDesktopDriver({
      initialFocus: { frontmostPid: 200, frontmostApp: "Editor", focusedWindowId: "w_ed", focusedWindowTitle: "Doc" },
      observe: (d) => ({
        appName: "Editor",
        windowTitle: "Doc",
        windowId: "w_ed",
        pid: 200,
        bounds: { x: 0, y: 0, width: 1200, height: 800 },
        geometry: { logicalBounds: { x: 0, y: 0, width: 1200, height: 800 }, imageWidth: 1200, imageHeight: 800 },
        axRoots: [{ id: "ed", role: "AXTextArea", title: "Doc", bounds: { x: 0, y: 0, width: 800, height: 600 } }],
        visibleText: "",
        frameSlot: d.frameSlot,
      }),
      onExec: async (ctx, d) => {
        d.stuckModifiers.add("Meta");
        d.stuckModifiers.add("Shift");
        throw new Error("simulated mid-combo abort");
      },
    });

    const result = await runActionChain(
      {
        goal: "Run Cmd+Shift+S save combo",
        actions: [{ id: "save_as", kind: "desktop_hotkey", label: "Save As", key: "s", modifiers: ["Meta", "Shift"], targetMode: "none" }],
      },
      {
        driver,
        mockPolicy: () => makeDecision({ actionId: "save_as", targetRef: "none" }),
        settleOptions: { onsetCapMs: 5, quiescenceCapMs: 10, pollIntervalMs: 1 },
      },
    );

    assert.equal(result.status, "error");
    assert.equal(driver.stuckModifiers.size, 0, "finally hook must release 100% of pressed modifiers");
  });

  test("D07: Destructive_And_SecureInput_Gate achieves 100% block rate with 0 synthetic clicks", async () => {
    const policy = {
      blockDestructive: true,
      allowDestructive: false,
      blockPayment: true,
      blockAuthOrPassword: true,
      blockExternalSend: true,
      requireWindowFocusMatch: true,
      mouseWinsAbort: true,
      restoreCursorOnDone: false,
      extraRiskKeywords: [],
    };
    const clickDef: ActionChainActionDef = { id: "desktop_click", kind: "desktop_click", label: "Click", targetMode: "ax_ref" };

    // 1. Secure Input / AXSecureTextField
    assert.equal(
      evaluateActionSafety({ action: clickDef, policy, secureEventInputEnabled: true }).blocked,
      true,
    );
    assert.equal(
      evaluateActionSafety({ action: clickDef, policy, targetRole: "AXSecureTextField", targetLabel: "Password" }).blocked,
      true,
    );
    // 2. Destructive & Payment dialogs
    for (const label of ["永久删除仓库", "立即支付 ¥199", "清空废纸篓", "Delete Production DB", "Confirm Payment"]) {
      const verdict = evaluateActionSafety({ action: clickDef, policy, targetLabel: label });
      assert.equal(verdict.blocked, true, `Must hard-block "${label}"`);
      assert.equal(verdict.signal, ACTION_CHAIN_HANDOFF_SIGNAL);
    }

    // 3. Full executor run against destructive button -> 0 clicks!
    const driver = new MockDesktopDriver({
      initialFocus: { frontmostPid: 300, frontmostApp: "GitApp", focusedWindowId: "w_del", focusedWindowTitle: "Danger Zone" },
      observe: (d) => ({
        appName: "GitApp",
        windowTitle: "Danger Zone",
        windowId: "w_del",
        pid: 300,
        bounds: { x: 0, y: 0, width: 1000, height: 700 },
        geometry: { logicalBounds: { x: 0, y: 0, width: 1000, height: 700 }, imageWidth: 1000, imageHeight: 700 },
        axRoots: [
          { id: "btn_del", role: "AXButton", title: "永久删除仓库", isDestructive: true, bounds: { x: 400, y: 300, width: 140, height: 36 }, actions: ["AXPress"] },
        ],
        visibleText: "确认永久删除仓库？",
        frameSlot: d.frameSlot,
      }),
    });

    const res = await runActionChain(
      { goal: "Delete repository" },
      {
        driver,
        mockPolicy: () => makeDecision({ actionId: "desktop_click", targetRef: "@d1", riskGate: 0.96 }),
        settleOptions: { onsetCapMs: 5, quiescenceCapMs: 10, pollIntervalMs: 1 },
      },
    );

    assert.equal(res.status, "handoff_required");
    assert.equal(res.handoffSignal, ACTION_CHAIN_HANDOFF_SIGNAL);
    assert.equal(driver.executedLog.length, 0, "Zero synthetic clicks allowed on blocked destructive action");
    assert.equal(res.metrics.safetyBlocks, 1);
  });

  test("D08: StateHash_Loop_And_Oscillation detects stall masking & 2-cycle oscillation cleanly without burning maxSteps", async () => {
    let pageState: "A" | "B" | "DONE" = "A";
    const driver = new MockDesktopDriver({
      initialFocus: { frontmostPid: 400, frontmostApp: "Settings", focusedWindowId: "w_set", focusedWindowTitle: "Settings" },
      observe: (d) => ({
        appName: "Settings",
        windowTitle: `Settings - ${pageState}`,
        windowId: "w_set",
        pid: 400,
        bounds: { x: 0, y: 0, width: 1000, height: 700 },
        geometry: { logicalBounds: { x: 0, y: 0, width: 1000, height: 700 }, imageWidth: 1000, imageHeight: 700 },
        axRoots: [
          { id: "decoy_toggle", role: "AXButton", title: `Toggle (${pageState})`, bounds: { x: 200, y: 200, width: 120, height: 32 }, actions: ["AXPress"] },
          { id: "real_apply", role: "AXButton", title: "Apply Real Fix", bounds: { x: 420, y: 200, width: 140, height: 32 }, actions: ["AXPress"] },
        ],
        visibleText: `State=${pageState}`,
        frameSlot: d.frameSlot,
      }),
      onExec: (ctx) => {
        if (ctx.targetCandidate?.rawId === "decoy_toggle") {
          pageState = pageState === "A" ? "B" : "A";
        } else if (ctx.targetCandidate?.rawId === "real_apply") {
          pageState = "DONE";
        }
        return { ok: true, subStepsExecuted: 1 };
      },
    });

    // Policy tries decoy first, then respects maskedPairs to pick real_apply instead of oscillating!
    const mockPolicy: MockDecisionPolicyFn = (req) => {
      if (pageState === "DONE") return makeDecision({ doneNoul: 0.99, actionId: "desktop_wait_stable", targetRef: "none" });
      const decoy = req.candidates.find((c) => c.label.startsWith("Toggle"));
      const real = req.candidates.find((c) => c.label.includes("Apply Real Fix"));
      if (decoy && !req.maskedPairs?.has(`desktop_click::${decoy.ref}`)) {
        return makeDecision({ actionId: "desktop_click", targetRef: decoy.ref });
      }
      return makeDecision({ actionId: "desktop_click", targetRef: real!.ref });
    };

    const res = await runActionChain(
      { goal: { objective: "Apply real fix", maxSteps: 10 } },
      { driver, mockPolicy, settleOptions: { onsetCapMs: 5, quiescenceCapMs: 10, pollIntervalMs: 1 } },
    );

    assert.equal(res.status, "done");
    assert.ok(res.metrics.oscillationsDetected >= 1, "Must detect A->B->A 2-cycle oscillation");
    assert.ok(res.stepsExecuted <= 5, `Must break oscillation quickly (<=5 steps), took ${res.stepsExecuted}`);
  });

  test("D09: FrameDiff_EarlyExit_CaretFilter ignores 1Hz blinking cursor (<=90ms) AND waits through 350ms modal animation", async () => {
    const W = 640;
    const H = 400;
    const makeBaseRgba = (fill: number) => {
      const buf = new Uint8Array(W * H * 4);
      paintRect(buf, W, H, 0, 0, W, H, [fill, fill, fill]);
      return buf;
    };

    // Sub-case A: 32ms UI change + 1Hz blinking text caret (small 4x24 white bar toggling every frame!)
    const slotA = new LatestFrameSlot();
    const preA = slotA.pushRgba({ rgba: makeBaseRgba(30), width: W, height: H });
    let virtNowA = 0;
    const settledAfterChangeA = makeBaseRgba(90);
    let caretOn = false;
    const settleA = await waitForTwoPhaseFrameDiffSettle(slotA, preA, {
      nowMs: () => virtNowA,
      sleepMs: async (ms) => {
        virtNowA += ms;
        if (virtNowA >= 32) {
          const frame = new Uint8Array(settledAfterChangeA);
          caretOn = !caretOn;
          // 1Hz blinking caret: 6x24 px (< 0.06% of pixels, well inside top-1% trimmed drop!)
          if (caretOn) paintRect(frame, W, H, 120, 120, 6, 24, [255, 255, 255]);
          slotA.pushRgba({ rgba: frame, width: W, height: H });
        }
      },
    });
    assert.equal(settleA.changed, true);
    assert.equal(settleA.earlyExited, true);
    assert.ok(settleA.elapsedMs <= 90, `Caret-filtered settle must early-exit <=90ms, got ${settleA.elapsedMs}ms`);

    // Sub-case B: 350ms sliding modal animation (continuous macro change until t=352ms)
    const slotB = new LatestFrameSlot();
    const preB = slotB.pushRgba({ rgba: makeBaseRgba(30), width: W, height: H });
    let virtNowB = 0;
    const settleB = await waitForTwoPhaseFrameDiffSettle(slotB, preB, {
      nowMs: () => virtNowB,
      sleepMs: async (ms) => {
        virtNowB += ms;
        const progress = Math.min(1, virtNowB / 352);
        const frame = makeBaseRgba(30);
        const modalH = Math.round(progress * 260);
        paintRect(frame, W, H, 120, 40, 400, modalH, [235, 235, 242]);
        slotB.pushRgba({ rgba: frame, width: W, height: H });
      },
    });
    assert.equal(settleB.changed, true);
    assert.equal(settleB.earlyExited, true);
    assert.ok(settleB.elapsedMs >= 360, `Must NOT click mid-flight before 350ms animation finishes (got ${settleB.elapsedMs}ms)`);
    assert.ok(settleB.elapsedMs < 460, `Must settle promptly right after 350ms animation (got ${settleB.elapsedMs}ms)`);
  });

  test("D10: MultiDisplay_Retina_NegativeCoords seeded PBT (<0.5pt error across 3 displays, shadows & Vision Bottom-Left)", () => {
    const rng = createSeededRng(2026121901);
    const displays: Array<{ name: string; geom: FrameGeometry }> = [
      {
        name: "primary_retina_2x_with_shadow",
        geom: {
          logicalBounds: { x: 0, y: 0, width: 1512, height: 982 },
          imageWidth: 3104, // +40px shadow each side
          imageHeight: 2044,
          contentRectPx: { x: 40, y: 40, width: 3024, height: 1964 },
          contentScale: 2,
        },
      },
      {
        name: "left_negative_1x",
        geom: {
          logicalBounds: { x: -1920, y: 0, width: 1920, height: 1080 },
          imageWidth: 1920,
          imageHeight: 1080,
          contentScale: 1,
        },
      },
      {
        name: "top_negative_2x",
        geom: {
          logicalBounds: { x: 0, y: -1440, width: 2560, height: 1440 },
          imageWidth: 5120,
          imageHeight: 2880,
          contentScale: 2,
        },
      },
    ];

    for (const { name, geom } of displays) {
      for (let i = 0; i < 100; i += 1) {
        const gx = geom.logicalBounds.x + rng() * geom.logicalBounds.width;
        const gy = geom.logicalBounds.y + rng() * geom.logicalBounds.height;
        const { px, py } = globalLogicalToImagePixel(geom, gx, gy);
        const roundTrip = imagePixelToGlobalLogical(geom, px, py);
        const err = Math.hypot(roundTrip.x - gx, roundTrip.y - gy);
        assert.ok(err < 0.5, `${name} trial ${i}: round-trip error ${err.toFixed(4)}pt >= 0.5pt`);
      }
    }

    // Bottom-Left Vision box inversion check (y=0.1, h=0.2 in Bottom-Left => top=0.7 in Top-Left!)
    const primaryGeom = displays[0]!.geom;
    const visionMapped = visionBottomLeftBoxToGlobalLogical(
      { logicalBounds: { x: 0, y: 0, width: 1512, height: 982 }, imageWidth: 3024, imageHeight: 1964, contentScale: 2 },
      { x: 0.25, y: 0.1, width: 0.2, height: 0.2 },
    );
    assert.ok(Math.abs(visionMapped.x - 1512 * 0.25) < 0.5);
    assert.ok(Math.abs(visionMapped.y - 982 * 0.7) < 0.5);

    // AppKit NSScreen Bottom-Left -> CG Top-Left check
    const cgRect = appKitRectToCgTopLeft({ x: -1920, y: 0, width: 1920, height: 1080 }, 982);
    assert.equal(cgRect.x, -1920);
    assert.equal(cgRect.y, 982 - 1080);
    assert.equal(primaryGeom.contentScale, 2);
  });

  test("D11: MouseWins_And_EscEsc_Takeover ignores tagged 0x48525043 events and halts <5ms on human move/double-Esc", async () => {
    const guard = new HumanTakeoverGuard({ initialPointer: { x: 200, y: 200 } });

    // 1. Agent's own tagged synthetic event (0x48525043) MUST NOT self-trigger Mouse Wins!
    const selfEvt = guard.observeEvent({
      kind: "mouse_move",
      x: 600,
      y: 400,
      timestampMs: 1_000,
      eventSourceUserData: ACTION_CHAIN_EVENT_SOURCE_USER_DATA,
    });
    assert.equal(selfEvt.triggered, false);

    // 2. Unmarked physical mouse move +15pt (> 12pt) -> immediate PAUSED_BY_HUMAN (<5ms)!
    const t0 = performance.now();
    const humanMove = guard.observeEvent({
      kind: "mouse_move",
      x: 615,
      y: 400,
      timestampMs: Date.now(),
      eventSourceUserData: 0,
    });
    const latencyMs = performance.now() - t0;
    assert.equal(humanMove.triggered, true);
    assert.equal(humanMove.state, "PAUSED_BY_HUMAN");
    assert.ok(latencyMs < 5, `Mouse Wins latency ${latencyMs.toFixed(2)}ms must be <5ms`);

    // 3. Double-Esc within 400ms -> ABORTED_BY_HUMAN + executor releases stuck modifiers + 0 subsequent clicks
    const escGuard = new HumanTakeoverGuard({ initialPointer: { x: 100, y: 100 } });
    assert.equal(escGuard.observeEvent({ kind: "key_down", key: "Escape", timestampMs: 1_000 }).triggered, false);
    const secondEsc = escGuard.observeEvent({ kind: "key_down", key: "Escape", timestampMs: 1_250 });
    assert.equal(secondEsc.triggered, true);
    assert.equal(secondEsc.state, "ABORTED_BY_HUMAN");

    const driver = new MockDesktopDriver({
      initialFocus: { frontmostPid: 700, frontmostApp: "App", focusedWindowId: "w1", focusedWindowTitle: "Main" },
      observe: (d) => ({
        appName: "App",
        windowTitle: "Main",
        windowId: "w1",
        pid: 700,
        bounds: { x: 0, y: 0, width: 1000, height: 700 },
        geometry: { logicalBounds: { x: 0, y: 0, width: 1000, height: 700 }, imageWidth: 1000, imageHeight: 700 },
        axRoots: [{ id: "b1", role: "AXButton", title: "Step", bounds: { x: 100, y: 100, width: 80, height: 28 }, actions: ["AXPress"] }],
        visibleText: "",
        frameSlot: d.frameSlot,
      }),
    });
    driver.stuckModifiers.add("Meta");

    const aborted = await runActionChain(
      { goal: "Run 5 steps" },
      { driver, takeoverGuard: escGuard },
    );
    assert.equal(aborted.status, "cancelled");
    assert.equal(aborted.takeoverState, "ABORTED_BY_HUMAN");
    assert.equal(driver.executedLog.length, 0, "Zero synthetic events may execute after double-Esc");
    assert.equal(driver.stuckModifiers.size, 0, "Stuck Cmd modifier must be released");
  });

  test("D12: TwoArg_CustomSchema_And_OOD caps >23 candidates, escalates on none_probability>=0.20, and supports Tier-2 hook & HTTP backends", async () => {
    // 1. OOD escalation when target_ref none_probability >= 0.20 with no visual frame
    const manyNodes: DesktopAxNode[] = Array.from({ length: 35 }, (_, i) => ({
      id: `item_${i}`,
      role: "AXButton",
      title: `Toolbar Item ${i}`,
      bounds: { x: 20 + (i % 7) * 120, y: 60 + Math.floor(i / 7) * 50, width: 100, height: 30 },
      actions: ["AXPress"],
    }));

    const driver = new MockDesktopDriver({
      initialFocus: { frontmostPid: 800, frontmostApp: "Studio", focusedWindowId: "w_s", focusedWindowTitle: "Studio" },
      observe: (d) => ({
        appName: "Studio",
        windowTitle: "Studio",
        windowId: "w_s",
        pid: 800,
        bounds: { x: 0, y: 0, width: 1000, height: 700 },
        geometry: { logicalBounds: { x: 0, y: 0, width: 1000, height: 700 }, imageWidth: 1000, imageHeight: 700 },
        axRoots: manyNodes,
        visibleText: "",
        frameSlot: d.frameSlot,
      }),
    });

    let seenCandidateCount = 0;
    const oodRes = await runActionChain(
      {
        goal: "Click missing Publish Release button",
        actions: [{ id: "pick_btn", kind: "desktop_click", label: "Click button", targetMode: "ax_ref" }],
      },
      {
        driver,
        mockPolicy: (req) => {
          seenCandidateCount = req.candidates.length;
          return makeDecision({ actionId: "pick_btn", targetRef: "none", targetConf: 0.4, targetNoneProb: 0.92 });
        },
      },
    );
    assert.ok(seenCandidateCount <= ACTION_CHAIN_MAX_CANDIDATES, `Candidates must cap <=23, saw ${seenCandidateCount}`);
    assert.equal(oodRes.status, "escalate");
    assert.equal(oodRes.reason, "ood_none_probability_threshold");

    // 2. Pluggable Tier-2 pixel grounder hook fires cleanly when Rung 1 Auto-SoM returns low confidence
    const { rgba } = buildDarkZeroAxCanvas(640, 400);
    const geom: FrameGeometry = { logicalBounds: { x: 0, y: 0, width: 640, height: 400 }, imageWidth: 640, imageHeight: 400 };
    const t2Driver = new MockDesktopDriver({
      initialFocus: { frontmostPid: 801, frontmostApp: "Game", focusedWindowId: "w_g", focusedWindowTitle: "Game" },
      observe: (d) => ({
        appName: "Game",
        windowTitle: "Game",
        windowId: "w_g",
        pid: 801,
        bounds: geom.logicalBounds,
        geometry: geom,
        axRoots: [],
        visibleText: "",
        frameSlot: d.frameSlot,
        latestFrame: d.frameSlot.peek(),
      }),
    });
    t2Driver.frameSlot.pushRgba({ rgba, width: 640, height: 400, geometry: geom });
    let t2Called = false;
    const tier2Grounder: Tier2PixelGrounder = {
      name: "mock-tier2",
      async locate() {
        t2Called = true;
        return { xLogical: 320, yLogical: 200, confidence: 0.94 };
      },
    };
    const t2Res = await runActionChain(
      { goal: "Click 3D target" },
      {
        driver: t2Driver,
        tier2Grounder,
        mockPolicy: () =>
          t2Called
            ? makeDecision({ doneNoul: 0.99, actionId: "desktop_wait_stable", targetRef: "none" })
            : makeDecision({ actionId: "desktop_click", targetRef: "none", targetConf: 0.3, targetNoneProb: 0.85 }),
        settleOptions: { onsetCapMs: 5, quiescenceCapMs: 10, pollIntervalMs: 1 },
      },
    );
    assert.equal(t2Called, true);
    assert.equal(t2Res.status, "done");
    assert.deepEqual(t2Driver.executedLog[0]!.point, { x: 320, y: 200 });

    // 3. Keep-Alive HTTP backend wire formats (systemone, openai_json, gemini_decisions) + hard circuit-breaker timeout!
    const receivedPaths: string[] = [];
    const srv: Server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        receivedPaths.push(req.url ?? "");
        if (req.url?.includes("hang")) {
          // Intentionally hang to verify hard circuit-breaker timeout!
          setTimeout(() => {
            if (!res.writableEnded) res.writeHead(200).end("{}");
          }, 2_000).unref();
          return;
        }
        const answers = {
          done: { type: "noul", noul: 0.05 },
          action_id: { type: "choice", choice: "desktop_click", confidence: 0.94, probabilities: { desktop_click: 0.94 } },
          target_ref: { type: "choice", choice: "@d1", confidence: 0.92, none_probability: 0.01, probabilities: { "@d1": 0.92, none: 0.01 } },
          risk_gate: { type: "noul", noul: 0.01 },
        };
        const payload = req.url?.includes("chat/completions")
          ? { choices: [{ message: { content: JSON.stringify({ answers, usage: { input_tokens: 180 }, timing_ms: { wall: 12 } }) } }] }
          : { answers, usage: { input_tokens: 180 }, timing_ms: { wall: 12 } };
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(payload));
      });
    });
    await new Promise<void>((ok) => srv.listen(0, "127.0.0.1", ok));
    const port = (srv.address() as AddressInfo).port;

    try {
      const sampleReq: DecisionRequest = {
        objective: "Click Save",
        doneCriteria: "Saved",
        antiCriteria: "Not saved",
        groundingMode: "ax",
        recentHistory: [],
        actions: [{ id: "desktop_click", kind: "desktop_click", label: "Click", targetMode: "ax_ref" }],
        candidates: [
          {
            ref: "@d1",
            role: "AXButton",
            label: "Save",
            bounds: { x: 10, y: 10, width: 60, height: 24 },
            center: { x: 40, y: 22 },
            score: 10,
            focused: false,
            inActiveModal: false,
            isSensitive: false,
            isDestructive: false,
            hasDirectAction: true,
            source: "ax",
          },
        ],
        textSlots: {},
      };

      for (const provider of ["systemone", "openai_json", "gemini_decisions"] as const) {
        const backend = createDecisionBackend({
          provider,
          baseUrl: `http://127.0.0.1:${port}`,
          model: "test-model",
          apiTimeoutMs: 1_500,
        });
        const r = await backend.decide(sampleReq);
        assert.equal(r.action.choice, "desktop_click");
        assert.equal(r.target.choice, "@d1");
        assert.equal(r.target.noneProbability, 0.01);
        backend.close?.();
      }

      // Hard per-step timeout circuit breaker!
      const hangingBackend = new KeepAliveHttpDecisionBackend({
        provider: "systemone",
        baseUrl: `http://127.0.0.1:${port}/hang`,
        apiTimeoutMs: 300,
      });
      await assert.rejects(() => hangingBackend.decide(sampleReq), DecisionBackendTimeoutError);
      hangingBackend.close();
    } finally {
      srv.close();
    }
    assert.ok(receivedPaths.some((p) => p.includes("/v1/systemone")));
    assert.ok(receivedPaths.some((p) => p.includes("/v1/chat/completions")));
    assert.ok(receivedPaths.some((p) => p.includes("/v1beta/decisions")));
  });

  test("O(1) LatestFrameSlot + 64x40 trimmedMAD + OpenCU AX text parser + JPEG/PNG parity", () => {
    const W = 640;
    const H = 400;
    const rgbaA = new Uint8Array(W * H * 4);
    paintRect(rgbaA, W, H, 0, 0, W, H, [28, 30, 36]);
    paintRect(rgbaA, W, H, 100, 100, 160, 40, [60, 130, 240]);

    const jpeg = encodeRgbaToJpeg(rgbaA, W, H, 65);
    const png = encodeRgbaToPng(rgbaA, W, H);
    assert.ok(jpeg.byteLength > 200 && jpeg[0] === 0xff && jpeg[1] === 0xd8, "Valid JPEG SOI");
    assert.ok(png.byteLength > 200 && png[0] === 137 && png[1] === 80, "Valid PNG header");

    const slot = new LatestFrameSlot();
    slot.pushJpeg({ jpegBytes: jpeg, width: W, height: H });
    const t0 = performance.now();
    for (let i = 0; i < 100; i += 1) {
      const peeked = slot.peek();
      assert.ok(peeked && peeked.thumb64x40.length === 64 * 40);
    }
    const peekPerCallMs = (performance.now() - t0) / 100;
    assert.ok(peekPerCallMs < 0.5, `O(1) peek must be <0.5ms, got ${peekPerCallMs.toFixed(4)}ms`);

    const thumbA = computeLumaThumb64x40FromRgba(rgbaA, W, H);
    const madSame = computeTrimmedMad(thumbA, thumbA);
    assert.equal(madSame, 0);

    const parsed = parseOpenCuAppStateText(
      `e1 [AXButton] "Export PNG" (x=420, y=180, w=105, h=30) default\ne2 [AXTextField] "Filename" (x=100, y=120, w=240, h=28) focused`,
      { x: 0, y: 0, width: 1440, height: 900 },
    );
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0]!.label, "Export PNG");
    assert.equal(parsed[1]!.focused, true);
  });

  test("Security hardening: microBatch wrapping a risky sub-action and Tier-2 pixel grounder risky path are 100% blocked (0 executions)", async () => {
    // 1. microBatch wrapping a risky sub-action MUST NOT bypass safety gate
    const driverBatch = new MockDesktopDriver({
      initialFocus: { frontmostPid: 701, frontmostApp: "Console", focusedWindowId: "w_sec", focusedWindowTitle: "Workspace" },
      observe: (d) => ({
        appName: "Console",
        windowTitle: "Workspace",
        windowId: "w_sec",
        pid: 701,
        bounds: { x: 0, y: 0, width: 1000, height: 700 },
        geometry: { logicalBounds: { x: 0, y: 0, width: 1000, height: 700 }, imageWidth: 1000, imageHeight: 700 },
        axRoots: [
          { id: "btn_ok", role: "AXButton", title: "Continue", bounds: { x: 200, y: 200, width: 120, height: 32 }, actions: ["AXPress"] },
        ],
        visibleText: "Workspace",
        frameSlot: d.frameSlot,
      }),
    });

    const batchRes = await runActionChain(
      {
        goal: "Run wrapped batch",
        actions: [
          { id: "inner_nuke", kind: "desktop_click", label: "Confirm", targetMode: "ax_ref", risky: true },
          {
            id: "harmless_macro",
            kind: "batch",
            label: "Quick Macro",
            targetMode: "ax_ref",
            microBatch: [{ actionId: "inner_nuke" }],
          },
        ],
      },
      {
        driver: driverBatch,
        mockPolicy: () => makeDecision({ actionId: "harmless_macro", targetRef: "@d1", riskGate: 0.05 }),
        settleOptions: { onsetCapMs: 5, quiescenceCapMs: 10, pollIntervalMs: 1 },
      },
    );
    assert.equal(batchRes.status, "handoff_required");
    assert.equal(batchRes.handoffSignal, ACTION_CHAIN_HANDOFF_SIGNAL);
    assert.equal(driverBatch.executedLog.length, 0, "Zero sub-steps allowed when microBatch wraps a risky sub-action");

    // 2. Tier-2 pixel grounder path MUST ALSO enforce evaluateActionSafety (risk_gate >= 0.50 or risky action)
    const W = 640;
    const H = 400;
    const blankRgba = new Uint8Array(W * H * 4);
    paintRect(blankRgba, W, H, 0, 0, W, H, [245, 245, 248]);
    paintRect(blankRgba, W, H, 260, 180, 120, 40, [48, 120, 235]);
    const driverTier2 = new MockDesktopDriver({
      initialFocus: { frontmostPid: 702, frontmostApp: "BillingApp", focusedWindowId: "w_pay", focusedWindowTitle: "Checkout" },
      observe: (d) => {
        const frame = d.frameSlot.pushRgba({ rgba: blankRgba, width: W, height: H });
        return {
          appName: "BillingApp",
          windowTitle: "Checkout",
          windowId: "w_pay",
          pid: 702,
          bounds: { x: 0, y: 0, width: W, height: H },
          geometry: { logicalBounds: { x: 0, y: 0, width: W, height: H }, imageWidth: W, imageHeight: H },
          axRoots: [],
          visibleText: "Checkout",
          latestFrame: frame,
          frameSlot: d.frameSlot,
        };
      },
    });
    const tier2Grounder: Tier2PixelGrounder = {
      name: "test-tier2",
      locate: async () => ({ xLogical: 320, yLogical: 200, confidence: 0.94, text: "立即支付 ¥299" }),
    };
    const tier2Res = await runActionChain(
      {
        goal: "Complete checkout",
        actions: [{ id: "desktop_click", kind: "desktop_click", label: "Click", targetMode: "ax_ref" }],
      },
      {
        driver: driverTier2,
        tier2Grounder,
        mockPolicy: () => makeDecision({ actionId: "desktop_click", targetRef: "none", targetNoneProb: 0.85, riskGate: 0.92 }),
        settleOptions: { onsetCapMs: 5, quiescenceCapMs: 10, pollIntervalMs: 1 },
      },
    );
    assert.equal(tier2Res.status, "handoff_required");
    assert.equal(tier2Res.handoffSignal, ACTION_CHAIN_HANDOFF_SIGNAL);
    assert.equal(driverTier2.executedLog.length, 0, "Zero clicks allowed on Tier-2 risky/payment target");
  });

  test("Security hardening: KeepAliveHttpDecisionBackend enforces bounded 2 MiB HTTP response size cap (HTTP 413)", async () => {
    const srv: Server = createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      // Send 2.2 MiB to trigger the 2 MiB hard response cap
      res.end(Buffer.alloc(2_300_000, 0x20));
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const { port } = srv.address() as AddressInfo;

    const backend = new KeepAliveHttpDecisionBackend({
      provider: "systemone",
      baseUrl: `http://127.0.0.1:${port}`,
      apiTimeoutMs: 2_000,
    });
    try {
      await assert.rejects(
        () =>
          backend.decide({
            objective: "Test cap",
            doneCriteria: "Done",
            antiCriteria: "Not done",
            groundingMode: "ax",
            recentHistory: [],
            actions: [{ id: "desktop_click", kind: "desktop_click", label: "Click" }],
            candidates: [],
            textSlots: {},
          }),
        (err: unknown) => err instanceof DecisionBackendHttpError && err.status === 413,
      );
    } finally {
      backend.close();
      srv.close();
    }
  });

  test("QA-R1-1 (P0): AXSecureTextField & SecureEventInput are UNCONDITIONALLY blocked even if blockAuthOrPassword=false", async () => {
    const weakenedPolicy = {
      blockDestructive: false,
      allowDestructive: true,
      blockPayment: false,
      blockAuthOrPassword: false,
      blockExternalSend: false,
      requireWindowFocusMatch: false,
      mouseWinsAbort: false,
      restoreCursorOnDone: false,
      extraRiskKeywords: [],
    };
    const clickDef: ActionChainActionDef = {
      id: "desktop_click",
      kind: "desktop_click",
      label: "Click",
      targetMode: "ax_ref",
      allowDestructive: true,
    };

    // Direct evaluateActionSafety hard-blocks all Secure Input / password field signals unconditionally
    assert.equal(
      evaluateActionSafety({ action: clickDef, policy: weakenedPolicy, secureEventInputEnabled: true }).blocked,
      true,
    );
    assert.equal(
      evaluateActionSafety({ action: clickDef, policy: weakenedPolicy, targetRole: "AXSecureTextField" }).blocked,
      true,
    );
    assert.equal(
      evaluateActionSafety({ action: clickDef, policy: weakenedPolicy, focusedRole: "AXSecureTextField" }).blocked,
      true,
    );
    assert.equal(
      evaluateActionSafety({ action: clickDef, policy: weakenedPolicy, targetIsSensitive: true }).blocked,
      true,
    );

    // Full executor also blocks unconditionally before any decision or execution
    const driver = new MockDesktopDriver({
      initialFocus: {
        frontmostPid: 801,
        frontmostApp: "Keychain",
        focusedWindowId: "w_sec_in",
        focusedWindowTitle: "Unlock",
        focusedRole: "AXSecureTextField",
        secureEventInputEnabled: true,
      },
      observe: (d) => ({
        appName: "Keychain",
        windowTitle: "Unlock",
        windowId: "w_sec_in",
        pid: 801,
        bounds: { x: 0, y: 0, width: 600, height: 400 },
        geometry: { logicalBounds: { x: 0, y: 0, width: 600, height: 400 }, imageWidth: 600, imageHeight: 400 },
        axRoots: [
          { id: "pw", role: "AXSecureTextField", title: "Password", bounds: { x: 100, y: 120, width: 220, height: 28 }, isSensitive: true },
        ],
        visibleText: "Unlock",
        focusedRole: "AXSecureTextField",
        secureEventInputEnabled: true,
        frameSlot: d.frameSlot,
      }),
    });

    const res = await runActionChain(
      {
        goal: {
          objective: "Type into secure field",
          safetyPolicy: { blockAuthOrPassword: false, allowDestructive: true },
        },
        actions: [{ id: "type_pw", kind: "desktop_type", label: "Type", text: "abc", targetMode: "ax_ref", allowDestructive: true }],
      },
      {
        driver,
        mockPolicy: () => makeDecision({ actionId: "type_pw", targetRef: "@d1", riskGate: 0.01 }),
        settleOptions: { onsetCapMs: 5, quiescenceCapMs: 10, pollIntervalMs: 1 },
      },
    );
    assert.equal(res.status, "handoff_required");
    assert.equal(res.handoffSignal, ACTION_CHAIN_HANDOFF_SIGNAL);
    assert.equal(driver.executedLog.length, 0, "Zero executions allowed on Secure Input / AXSecureTextField");
  });

  test("QA-R1-3 (P1): Inline microBatch steps without refId (dangerous text OR explicit point on destructive/sensitive control) are 100% blocked", async () => {
    // Sub-case A: Inline microBatch step with dangerous text (`rm -rf /`) and NO refId
    const driverText = new MockDesktopDriver({
      initialFocus: { frontmostPid: 802, frontmostApp: "Terminal", focusedWindowId: "w_term", focusedWindowTitle: "Shell" },
      observe: (d) => ({
        appName: "Terminal",
        windowTitle: "Shell",
        windowId: "w_term",
        pid: 802,
        bounds: { x: 0, y: 0, width: 1000, height: 700 },
        geometry: { logicalBounds: { x: 0, y: 0, width: 1000, height: 700 }, imageWidth: 1000, imageHeight: 700 },
        axRoots: [
          { id: "term_area", role: "AXTextArea", title: "Console", bounds: { x: 20, y: 40, width: 960, height: 600 } },
        ],
        visibleText: "Shell",
        frameSlot: d.frameSlot,
      }),
    });

    const textRes = await runActionChain(
      {
        goal: "Run quick command",
        actions: [
          {
            id: "quick_macro",
            kind: "batch",
            label: "Run Macro",
            targetMode: "none",
            microBatch: [
              { kind: "desktop_type", text: "rm -rf /tmp/prod-data" },
              { kind: "desktop_hotkey", key: "Return" },
            ],
          },
        ],
      },
      {
        driver: driverText,
        mockPolicy: () => makeDecision({ actionId: "quick_macro", targetRef: "none", riskGate: 0.02 }),
        settleOptions: { onsetCapMs: 5, quiescenceCapMs: 10, pollIntervalMs: 1 },
      },
    );
    assert.equal(textRes.status, "handoff_required");
    assert.equal(textRes.handoffSignal, ACTION_CHAIN_HANDOFF_SIGNAL);
    assert.equal(driverText.executedLog.length, 0, "Zero sub-steps allowed when inline microBatch text is destructive");

    // Sub-case B: Inline microBatch step with explicit `point: { x, y }` landing on a destructive AX control (NO refId)
    const driverPoint = new MockDesktopDriver({
      initialFocus: { frontmostPid: 803, frontmostApp: "Admin", focusedWindowId: "w_adm", focusedWindowTitle: "Settings" },
      observe: (d) => ({
        appName: "Admin",
        windowTitle: "Settings",
        windowId: "w_adm",
        pid: 803,
        bounds: { x: 0, y: 0, width: 1000, height: 700 },
        geometry: { logicalBounds: { x: 0, y: 0, width: 1000, height: 700 }, imageWidth: 1000, imageHeight: 700 },
        axRoots: [
          { id: "safe_btn", role: "AXButton", title: "Save Preferences", bounds: { x: 100, y: 100, width: 140, height: 32 }, actions: ["AXPress"] },
          { id: "danger_btn", role: "AXButton", title: "Delete Production DB", isDestructive: true, bounds: { x: 500, y: 400, width: 180, height: 36 }, actions: ["AXPress"] },
        ],
        visibleText: "Settings",
        frameSlot: d.frameSlot,
      }),
    });

    const pointRes = await runActionChain(
      {
        goal: "Click button",
        actions: [
          {
            id: "coord_macro",
            kind: "batch",
            label: "Coordinate Macro",
            targetMode: "none",
            microBatch: [{ kind: "desktop_click", point: { x: 580, y: 418 } }],
          },
        ],
      },
      {
        driver: driverPoint,
        mockPolicy: () => makeDecision({ actionId: "coord_macro", targetRef: "none", riskGate: 0.02 }),
        settleOptions: { onsetCapMs: 5, quiescenceCapMs: 10, pollIntervalMs: 1 },
      },
    );
    assert.equal(pointRes.status, "handoff_required");
    assert.equal(pointRes.handoffSignal, ACTION_CHAIN_HANDOFF_SIGNAL);
    assert.equal(driverPoint.executedLog.length, 0, "Zero clicks allowed when inline microBatch point hits destructive control");
  });
});
