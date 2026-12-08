import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  computeClampedBottomScrollTop,
  computeOverscrollPastBottomPx,
  evaluateChatLayoutGap,
  reconcilePinnedChatScroll,
} from "../../apps/desktop/src/lib/chatLayoutTelemetry.ts";
import { canUseChatUi } from "../../apps/desktop/src/shell/agentInfo.ts";

const repoRoot = path.resolve(import.meta.dirname, "../..");

test("P0 regression (v0.3.12 live logs): overscroll_bottom_void (scroll=17978/1210, top=18225) clamps and re-pins instead of leaving 1473px void", () => {
  assert.equal(computeClampedBottomScrollTop(17978, 1210), 16768);
  assert.equal(computeOverscrollPastBottomPx(18225, 17978, 1210), 1457);
  assert.equal(computeOverscrollPastBottomPx(16768, 17978, 1210), 0);

  // Resize shrink while stuck to bottom: overscroll past bottom MUST force re-clamp.
  const resizeStuck = reconcilePinnedChatScroll({
    prevStickToBottom: true,
    prevScrollTop: 18225,
    scrollTop: 18225,
    scrollHeight: 17978,
    clientHeight: 1210,
    hasPrependAnchor: false,
    hasSelectionInside: false,
    source: "resize",
  });
  assert.deepEqual(resizeStuck, { nextStickToBottom: true, shouldPinToBottom: true });

  // Resize shrink even when unstuck: overscroll past maxScrollTop MUST clamp without stranding void.
  const resizeUnstuck = reconcilePinnedChatScroll({
    prevStickToBottom: false,
    prevScrollTop: 18225,
    scrollTop: 18225,
    scrollHeight: 17978,
    clientHeight: 1210,
    hasPrependAnchor: false,
    hasSelectionInside: false,
    source: "resize",
  });
  assert.deepEqual(resizeUnstuck, { nextStickToBottom: false, shouldPinToBottom: true });

  // Scroll event observing elastic overscroll past bottom MUST trigger clamp.
  const scrollOverscroll = reconcilePinnedChatScroll({
    prevStickToBottom: true,
    prevScrollTop: 16768,
    scrollTop: 17342,
    scrollHeight: 17978,
    clientHeight: 1210,
    hasPrependAnchor: false,
    hasSelectionInside: false,
    source: "scroll",
  });
  assert.deepEqual(scrollOverscroll, { nextStickToBottom: true, shouldPinToBottom: true });

  // After clamping to maxScrollTop (16768), evaluateChatLayoutGap reports zero anomaly.
  const afterClamp = evaluateChatLayoutGap({
    clientHeight: 1210,
    scrollHeight: 17978,
    scrollTop: computeClampedBottomScrollTop(17978, 1210),
    viewportBottom: 1210,
    contentBottom: 1210,
    hasMore: true,
    loadingOlder: false,
    stickToBottom: true,
    rowCount: 418,
    eventCount: 1158,
  });
  assert.equal(afterClamp, null);
});

test("Adversarial 500-step ChatUI shrink/grow/bounce stress never leaves unclamped overscroll or pinned drift", () => {
  let scrollHeight = 28_000;
  const clientHeight = 1210;
  let scrollTop = computeClampedBottomScrollTop(scrollHeight, clientHeight);
  let stick = true;

  for (let i = 0; i < 500; i += 1) {
    const prevTop = scrollTop;
    if (i % 5 === 0) {
      // Sudden content-visibility / card collapse shrink by up to 2,200px
      scrollHeight = Math.max(1800, scrollHeight - (400 + (i % 7) * 260));
    } else if (i % 5 === 1) {
      // Streaming burst growth
      scrollHeight += 180 + (i % 4) * 140;
    } else if (i % 5 === 2) {
      // Simulated WKWebView elastic overscroll past bottom
      scrollTop = computeClampedBottomScrollTop(scrollHeight, clientHeight) + 280;
    } else if (i % 5 === 3) {
      // User scrolls up to read history
      scrollTop = Math.max(0, scrollTop - 520);
      stick = false;
    } else {
      // User snaps back to bottom
      scrollTop = computeClampedBottomScrollTop(scrollHeight, clientHeight);
      stick = true;
    }

    const v = reconcilePinnedChatScroll({
      prevStickToBottom: stick,
      prevScrollTop: prevTop,
      scrollTop,
      scrollHeight,
      clientHeight,
      hasPrependAnchor: false,
      hasSelectionInside: false,
      source: i % 2 === 0 ? "resize" : "scroll",
    });
    stick = v.nextStickToBottom;
    if (v.shouldPinToBottom) {
      scrollTop = computeClampedBottomScrollTop(scrollHeight, clientHeight);
    }
    const overscroll = computeOverscrollPastBottomPx(scrollTop, scrollHeight, clientHeight);
    assert.ok(overscroll <= 2, `step ${i}: overscroll must be clamped (got ${overscroll}px)`);
    if (stick) {
      const drift = Math.max(0, scrollHeight - scrollTop - clientHeight);
      assert.equal(drift, 0, `step ${i}: pinned drift must be 0px (got ${drift}px)`);
    }
  }
});

test("ChatUI CSS & AgentsView enforce overscroll-behavior-y: contain and clamped pinning", () => {
  const css = fs.readFileSync(path.join(repoRoot, "apps/desktop/src/styles/chat-tools.css"), "utf8");
  assert.match(css, /\.chat-scroll\.agent-chat\s*\{[^}]*overscroll-behavior-y:\s*contain/s);

  const agentsView = fs.readFileSync(path.join(repoRoot, "apps/desktop/src/views/AgentsView.tsx"), "utf8");
  assert.ok(agentsView.includes("computeClampedBottomScrollTop"), "AgentsView must clamp scrollTop to scrollHeight - clientHeight");
  assert.ok(agentsView.includes("overscroll_bottom_void"), "AgentsView must self-heal overscroll_bottom_void");
});

test("canUseChatUi strictly hides ChatUI in plain shell / exitedToShell mode and enables it inside Agent Harnesses", () => {
  assert.equal(canUseChatUi(null), false);
  assert.equal(canUseChatUi({ isShell: true, harness: "shell" }), false);
  assert.equal(canUseChatUi({ isShell: true, harness: "zsh" }), false);
  assert.equal(canUseChatUi({ isShell: true, harness: "claude" }), false);
  assert.equal(canUseChatUi({ isShell: false, harness: "claude", exitedToShell: true }), false);
  assert.equal(canUseChatUi({ isShell: false, harness: "zsh" }), false);
  assert.equal(canUseChatUi({ isShell: false, harness: "" }), false);

  for (const h of ["claude", "codex", "omp", "antigravity", "opencode", "gemini", "mcode", "mimo", "kimi", "cursor"]) {
    assert.equal(canUseChatUi({ isShell: false, harness: h }), true, `expected ChatUI enabled for harness ${h}`);
  }

  const shellWork = fs.readFileSync(path.join(repoRoot, "apps/desktop/src/shell/ShellWork.tsx"), "utf8");
  assert.ok(
    shellWork.includes('content.kind === "agent" && agent && canUseChatUi(agent) && mode && onModeChange'),
    "PaneHead top-right ChatUI button must be gated by canUseChatUi(agent)",
  );
  const desktopShell = fs.readFileSync(path.join(repoRoot, "apps/desktop/src/shell/DesktopShell.tsx"), "utf8");
  assert.ok(
    desktopShell.includes('if (next === "chat" && !canUseChatUi(targetAgent)) return;'),
    "togglePaneMode shortcut must not switch plain shell into ChatUI",
  );
});

test("Sidebar restores tinted [本机]/[远程] device pill visually before space without middot concatenation", () => {
  const sidebar = fs.readFileSync(path.join(repoRoot, "apps/desktop/src/shell/ShellSidebar.tsx"), "utf8");
  const css = fs.readFileSync(path.join(repoRoot, "apps/desktop/src/styles/shell.css"), "utf8");
  assert.equal(sidebar.includes("v3-agent-meta-sep"), false, "ugly middot separator between space and machine must be removed");
  assert.ok(sidebar.includes("v3-dev-chip v3-dev-inline"), "inline device label must render as tinted chip with icon");
  assert.match(css, /\.v3-dev-inline\s*\{[^}]*order:\s*-1/s, "device pill must paint visually before space name");
  assert.ok(sidebar.includes("v3-agent-activity"), "ports and subagents must live cleanly on Row 3 activity strip");
});
