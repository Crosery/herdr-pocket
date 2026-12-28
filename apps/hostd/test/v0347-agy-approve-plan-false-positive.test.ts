import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, test } from "node:test";
import type { Agent } from "@herdr-pocket/protocol";
import { idleComposerText } from "../src/agyIdleComposer.ts";
import { AgyReviewBlockGate } from "../src/agyReviewBlockGate.ts";
import {
  isFalseAntigravityReviewBlock,
  isFalseBlockedState,
  type HcTerminal,
} from "../src/hc.ts";
import { Host } from "../src/host.ts";

function makeReviewBlockedHost(opts: {
  address?: string;
  turn?: number;
  seen?: number;
  statusMs?: number;
  screenText: string;
  useReadFallback?: boolean;
}) {
  const address = opts.address ?? "t5rv";
  const host = new Host({
    config: {
      deviceId: "dev-t031",
      name: "dev-t031",
      server: "https://pocket.example.com",
      token: randomUUID(),
    },
    readOnly: true,
    autoStartUniflo: false,
    log: () => {},
  });
  host.sources = ["hc"];
  const publishedFrames: Agent[][] = [];
  let scanCalls = 0;
  let screen = opts.screenText;
  let readFallback = Boolean(opts.useReadFallback);

  const term: HcTerminal = {
    address,
    state: "live",
    turn: opts.turn ?? 5,
    status_ms: opts.statusMs ?? 1_700_000_000_000,
    labels: opts.seen !== undefined ? { "herdr.seen": String(opts.seen) } : {},
    foreground: { pid: 4100, name: "antigravity", argv: ["agy"] },
    status: { app: "antigravity", state: "blocked", kind: "permission", msg: "Approve plan" },
  };
  host.hc.terminals.set(address, term);
  host.hc.snapshotWithMeta = async () => {
    scanCalls += 1;
    if (readFallback) return null;
    return { text: screen, ansi: screen, cols: 100, rows: 36, altScreen: false };
  };
  host.hc.read = async () => ({ text: screen, cols: 100, rows: 36 });
  (host as unknown as { send(f: unknown): void }).send = (f: unknown) => {
    const frame = f as { type?: string; agents?: Agent[] };
    if (frame?.type === "agents" && Array.isArray(frame.agents)) {
      publishedFrames.push(frame.agents);
    }
  };
  (host as unknown as { publish(): void; publishNow(): void }).publish = () =>
    (host as unknown as { publishNow(): void }).publishNow();

  return {
    host,
    term,
    publishedFrames,
    getScanCalls: () => scanCalls,
    setScreen(next: string, opts2?: { useReadFallback?: boolean }) {
      screen = next;
      if (opts2?.useReadFallback !== undefined) readFallback = opts2.useReadFallback;
    },
  };
}

describe("T-031: Antigravity Approve plan false-positive zero-flash gate & framed composer hardening", () => {
  test("Case 1: unverified raw Approve plan never flashes blocked before screen scan and immediately triggers a scan", async (t) => {
    const idleScreen = [
      "已完成排查并同步更新。",
      "                              1 artifact · /artifact to review",
      "──────────────────────────────────────────────────────────────",
      ">",
      "──────────────────────────────────────────────────────────────",
      "Gemini 4 Neon (XHigh) · 18% ctx · reviewing",
    ].join("\n");
    const fx = makeReviewBlockedHost({ turn: 7, seen: 7, screenText: idleScreen });
    t.after(() => fx.host.stop());

    let deferredResolve!: () => void;
    let markScanStarted!: () => void;
    const scanStarted = new Promise<void>((resolve) => {
      markScanStarted = resolve;
    });
    const scanGate = new Promise<void>((resolve) => {
      deferredResolve = resolve;
    });
    const origSnap = fx.host.hc.snapshotWithMeta.bind(fx.host.hc);
    fx.host.hc.snapshotWithMeta = async (addr, lines) => {
      markScanStarted();
      await scanGate;
      return origSnap(addr, lines);
    };

    // Initial publish BEFORE screen scan finishes MUST hold back `blocked / Approve plan`
    fx.host["publish"]();
    assert.equal(fx.publishedFrames.length, 1);
    const first = fx.publishedFrames[0]!.find((a) => a.localId === "t5rv");
    assert.ok(first);
    assert.equal(first.status, "idle", "unverified Approve plan must project demotedFinishedStatus (idle when seen)");
    assert.equal(first.statusKind, undefined);
    assert.equal(first.statusNote, undefined);

    // And publish() MUST have scheduled an immediate screen scan
    await scanStarted;
    deferredResolve();
    await fx.host["refreshScreenQueues"]();

    // After scan confirms idle reviewing screen, still zero blocked frames were ever emitted
    assert.equal(fx.getScanCalls() >= 1, true);
    for (const batch of fx.publishedFrames) {
      const a = batch.find((x) => x.localId === "t5rv");
      assert.notEqual(a?.status, "blocked", "idle Approve plan must never flash blocked at any point");
    }
  });

  test("Case 2: genuine Approve plan? / [y/n] / choice menu releases blocked + interaction after screen scan", async (t) => {
    const realMenuScreen = [
      "Approve plan?",
      "❯ 1. Proceed",
      "  2. Review changes",
      "  3. Reject",
      "Enter to select · ↑/↓ to navigate · Esc to cancel",
    ].join("\n");
    const fx = makeReviewBlockedHost({ turn: 4, seen: 3, screenText: realMenuScreen });
    t.after(() => fx.host.stop());

    // Pre-scan collect holds back while pending; scan immediately detects real interaction and releases blocked
    const before = fx.host.collect().find((a) => a.localId === "t5rv");
    assert.equal(before?.status, "done", "pre-scan unseen turn holds back as done before screen verification");

    fx.host.agents = fx.host.collect();
    await fx.host["refreshScreenQueues"]();
    const after = fx.host.collect().find((a) => a.localId === "t5rv");
    assert.equal(after?.status, "blocked", "real choice menu must release blocked after verification");
    assert.equal(after?.interaction?.kind, "permission");
    assert.equal(after?.interaction?.choices?.length, 3);

    // Also verify plain [y/n] modal without framed composer releases blocked + interaction
    const ynScreen = ["Apply destructive migration? [y/n]"].join("\n");
    fx.setScreen(ynScreen);
    fx.term.status_ms = (fx.term.status_ms ?? 0) + 1000;
    fx.host.agents = fx.host.collect();
    assert.notEqual(fx.host.agents.find((a) => a.localId === "t5rv")?.status, "blocked");
    await fx.host["refreshScreenQueues"]();
    const afterYn = fx.host.collect().find((a) => a.localId === "t5rv");
    assert.equal(afterYn?.status, "blocked");
    assert.equal(afterYn?.interaction?.kind, "permission");
  });

  test("Case 3: idle framed composer with Auto mode placeholder (single-line, narrow-wrapped, and plain hc.read() fallback) demotes 100%", async (t) => {
    const wrappedAutoModeScreen = [
      "已完成本次修复。",
      "                        1 artifact · /artifact to review",
      "──────────────────────────────────────────",
      "> Auto mode: edits & safe commands",
      "  auto-approved (shift+tab to cycle)",
      "──────────────────────────────────────────",
      "Gemini 4 Neon · 18% ctx · reviewing",
    ].join("\n");

    // Plain-text hc.read() fallback (no ANSI / cursor snapshot) MUST demote under Approve plan
    assert.equal(
      isFalseBlockedState({
        harness: "antigravity",
        status: "blocked",
        statusKind: "permission",
        statusNote: "Approve plan",
        screen: wrappedAutoModeScreen,
      }),
      true,
    );
    assert.equal(
      isFalseAntigravityReviewBlock({
        harness: "antigravity",
        status: "blocked",
        statusKind: "permission",
        statusNote: "Approve plan",
        screen: wrappedAutoModeScreen,
      }),
      true,
    );

    // Narrow-wrapped gray ANSI placeholder in idleComposerText strips cleanly too
    const gray = "\x1b[90m";
    const ansiWrapped = [
      "已完成本次修复。",
      "──────────────────────────────────────────",
      `\x1b[0;38;5;12m>\x1b[0m ${gray}Auto mode: edits & safe commands\x1b[0m`,
      `  ${gray}auto-approved (shift+tab to cycle)\x1b[0m`,
      "──────────────────────────────────────────",
      "Gemini 4 Neon · 18% ctx · idle",
    ].join("\n");
    const plainWrapped = ansiWrapped.replace(/\x1b\[[\d;]*m/g, "");
    const stripped = idleComposerText("antigravity", {
      text: plainWrapped,
      ansi: ansiWrapped,
      cols: 42,
      rows: 10,
      cursor: { x: 2, y: 2, visible: true },
    });
    assert.ok(stripped.includes("\n> \n──────────────────────────────────────────\n"), "wrapped gray hint should strip to empty prompt");

    // End-to-end Host verification on hc.read() fallback path (snapshotWithMeta returns null)
    const fx = makeReviewBlockedHost({ turn: 6, seen: 6, screenText: wrappedAutoModeScreen, useReadFallback: true });
    t.after(() => fx.host.stop());
    fx.host.agents = fx.host.collect();
    await fx.host["refreshScreenQueues"]();
    const after = fx.host.collect().find((a) => a.localId === "t5rv");
    assert.equal(after?.status, "idle");
  });

  test("Case 4: residual '> y' draft after misclicking Allow (y) inside framed composer + reviewing footer demotes and never deadlocks", async (t) => {
    const residualYScreen = [
      "等待你的下一步指令。",
      "                              1 artifact · /artifact to review",
      "──────────────────────────────────────────────────────────────",
      "> y",
      "──────────────────────────────────────────────────────────────",
      "Gemini 4 Neon (XHigh) · 24% ctx · reviewing",
    ].join("\n");

    assert.equal(
      isFalseBlockedState({
        harness: "antigravity",
        status: "blocked",
        statusKind: "permission",
        statusNote: "Approve plan",
        screen: residualYScreen,
      }),
      true,
    );
    assert.equal(
      isFalseAntigravityReviewBlock({
        harness: "antigravity",
        status: "blocked",
        statusKind: "permission",
        statusNote: "Approve plan",
        screen: residualYScreen,
      }),
      true,
    );

    const fx = makeReviewBlockedHost({ turn: 9, seen: 9, screenText: residualYScreen });
    t.after(() => fx.host.stop());
    fx.host.agents = fx.host.collect();
    await fx.host["refreshScreenQueues"]();
    const after = fx.host.collect().find((a) => a.localId === "t5rv");
    assert.equal(after?.status, "idle", "residual '> y' draft must demote cleanly instead of deadlocking Approve plan");
    assert.equal(after?.statusNote, undefined);
  });

  test("Case 5: background timer / Swarm footer pushing ctx·reviewing off-screen still demotes Approve plan", () => {
    const bgCronOnlyFooter = [
      "巡检完毕，等待定时触发。",
      "──────────────────────────────────────────────────────────────",
      ">",
      "──────────────────────────────────────────────────────────────",
      "  ● [17:20:34] cron (every 3 minutes) running",
      "  ● Swarm(发布流水线协同) Done · alt+s board",
    ].join("\n");

    assert.equal(
      isFalseBlockedState({
        harness: "antigravity",
        status: "blocked",
        statusKind: "permission",
        statusNote: "Approve plan",
        screen: bgCronOnlyFooter,
      }),
      true,
    );
    assert.equal(
      isFalseAntigravityReviewBlock({
        harness: "antigravity",
        status: "blocked",
        statusKind: "permission",
        statusNote: "Approve plan",
        screen: bgCronOnlyFooter,
      }),
      true,
    );

    // Even a generic Antigravity empty-composer block with background cron/Swarm footer demotes
    assert.equal(
      isFalseBlockedState({
        harness: "antigravity",
        status: "blocked",
        statusKind: "permission",
        statusNote: "",
        screen: bgCronOnlyFooter,
      }),
      true,
    );
  });

  test("Case 6: genuine approval/choice items inside a framed box ('> 1. Approve' / '> Allow once') are NEVER demoted", () => {
    const framedNumberedApprove = [
      "Review execution plan:",
      "──────────────────────────────────────────────────────────────",
      "> 1. Approve",
      "  2. Reject",
      "──────────────────────────────────────────────────────────────",
      "Gemini 4 Neon (XHigh) · 20% ctx · reviewing",
    ].join("\n");
    const framedAllowOnce = [
      "Tool permission:",
      "──────────────────────────────────────────────────────────────",
      "> Allow once",
      "──────────────────────────────────────────────────────────────",
      "Gemini 4 Neon (XHigh) · 20% ctx · reviewing",
    ].join("\n");

    for (const screen of [framedNumberedApprove, framedAllowOnce]) {
      assert.equal(
        isFalseBlockedState({
          harness: "antigravity",
          status: "blocked",
          statusKind: "permission",
          statusNote: "Approve plan",
          screen,
        }),
        false,
        "choice/approval line inside borders must NEVER be demoted",
      );
      assert.equal(
        isFalseAntigravityReviewBlock({
          harness: "antigravity",
          status: "blocked",
          statusKind: "permission",
          statusNote: "Approve plan",
          screen,
        }),
        false,
      );
    }
  });

  test("Case 7: genuine modal prompt ('Approve plan?' / 'Do you want to proceed?') directly above framed composer is NEVER demoted", async (t) => {
    const modalApprovePlanAbove = [
      "Approve plan?",
      "──────────────────────────────────────────────────────────────",
      ">",
      "──────────────────────────────────────────────────────────────",
      "Gemini 4 Neon (XHigh) · 20% ctx · reviewing",
    ].join("\n");
    const modalProceedAbove = [
      "Do you want to proceed?",
      "──────────────────────────────────────────────────────────────",
      ">",
      "──────────────────────────────────────────────────────────────",
      "Gemini 4 Neon (XHigh) · 20% ctx · reviewing",
    ].join("\n");

    for (const screen of [modalApprovePlanAbove, modalProceedAbove]) {
      assert.equal(
        isFalseBlockedState({
          harness: "antigravity",
          status: "blocked",
          statusKind: "permission",
          statusNote: "Approve plan",
          screen,
        }),
        false,
      );
      assert.equal(
        isFalseAntigravityReviewBlock({
          harness: "antigravity",
          status: "blocked",
          statusKind: "permission",
          statusNote: "Approve plan",
          screen,
        }),
        false,
      );

      // End-to-end Host verification: even without a choice menu (`detected === null`),
      // refreshScreenQueues MUST confirm real block and publish `blocked`!
      const fx = makeReviewBlockedHost({ turn: 5, seen: 5, screenText: screen });
      t.after(() => fx.host.stop());
      fx.host.agents = fx.host.collect();
      assert.equal(fx.host.agents.find((a) => a.localId === "t5rv")?.status, "idle");
      await fx.host["refreshScreenQueues"]();
      const published = fx.publishedFrames.at(-1)?.find((a) => a.localId === "t5rv");
      assert.equal(published?.status, "blocked", "real modal prompt above composer must confirm & publish blocked");
    }
  });

  test("Case 8: rawSig change resets gate and NEVER reuses stale confirmed approval on a newer idle turn", async (t) => {
    // Pure unit gate check
    const gate = new AgyReviewBlockGate();
    assert.equal(gate.shouldHoldUnverified("k", "sig-1"), true);
    assert.equal(gate.confirmRealBlock("k", "sig-1"), true);
    assert.equal(gate.shouldHoldUnverified("k", "sig-1"), false);
    // New rawSig immediately re-engages hold-until-verified
    assert.equal(gate.shouldHoldUnverified("k", "sig-2"), true);
    assert.equal(gate.needsScan("k", "sig-2"), true);
    assert.equal(gate.markDemoted("k", "sig-2"), true);
    assert.equal(gate.shouldHoldUnverified("k", "sig-2"), true);
    assert.equal(gate.needsScan("k", "sig-2"), false);

    // End-to-end Host check: turn 5 is a real approval -> confirmed blocked;
    // turn 6 advances rawSig with idle reviewing screen -> MUST hold back immediately & demote!
    const realModal = ["Approve plan?", "❯ 1. Proceed", "  2. Reject"].join("\n");
    const idleAfter = [
      "已按计划完成。",
      "                              1 artifact · /artifact to review",
      "──────────────────────────────────────────────────────────────",
      ">",
      "──────────────────────────────────────────────────────────────",
      "Gemini 4 Neon (XHigh) · 22% ctx · reviewing",
    ].join("\n");
    const fx = makeReviewBlockedHost({ turn: 5, seen: 4, statusMs: 1000, screenText: realModal });
    t.after(() => fx.host.stop());

    fx.host.agents = fx.host.collect();
    await fx.host["refreshScreenQueues"]();
    assert.equal(fx.host.collect().find((a) => a.localId === "t5rv")?.status, "blocked");

    // Advance turn/status_ms (new rawSig) while screen is now idle reviewing
    fx.term.turn = 6;
    fx.term.labels = { "herdr.seen": "6" };
    fx.term.status_ms = 2000;
    fx.setScreen(idleAfter);

    const beforeRescan = fx.host.collect().find((a) => a.localId === "t5rv");
    assert.equal(beforeRescan?.status, "idle", "new rawSig must NOT inherit stale confirmed blocked state");

    fx.host.agents = fx.host.collect();
    await fx.host["refreshScreenQueues"]();
    const afterRescan = fx.host.collect().find((a) => a.localId === "t5rv");
    assert.equal(afterRescan?.status, "idle");
  });
});
