import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Agent } from "@herdr-pocket/protocol";
import {
  STARTUP_AUTO_CHAT_SETTLE_MS,
  canUseChatUi,
  isAgentReadyForAutoChatSwitch,
  shouldAutoSwitchShellToChat,
  shouldDeferChatToTermForStartupGate,
} from "../src/shell/agentInfo.ts";
import { assertProperty, makeGen } from "../../../tests/_pbt.ts";

function makeAgent(overrides: Partial<Agent> & { exitedToShell?: boolean } = {}): Agent & { exitedToShell?: boolean } {
  return {
    key: "mac/hc:t58x",
    deviceId: "mac",
    source: "hc",
    localId: "t58x",
    harness: "codebuddy",
    title: "CodeBuddy",
    cwd: "/Users/demo/work_file/Taproom",
    status: "idle",
    isShell: false,
    updatedAt: 10_000,
    ...overrides,
  };
}

describe("Folder-trust startup gate readiness & premature auto-ChatUI switch prevention", () => {
  test("REGRESSION (Taproom / codebuddy t58x): cold-spawned agent without sessionKey does NOT prematurely switch term -> chat during startup trust window, stays in term while folder-trust prompt is active, and reverts auto-switched pane if startup gate appears", () => {
    const spawnMs = 1_000;
    // 1. Freshly spawned codebuddy (50ms old, no sessionKey, turn=0) -> NOT ready yet (prevents premature ChatUI hide of folder trust!)
    const coldCodebuddy = makeAgent({ sessionKey: undefined, turn: 0 });
    assert.equal(canUseChatUi(coldCodebuddy), true, "Manual ChatUI toggle remains available");
    assert.equal(
      isAgentReadyForAutoChatSwitch(coldCodebuddy, { nowMs: spawnMs + 50, nonShellSinceMs: spawnMs }),
      false,
      "Cold-spawned CLI without sessionKey must NOT prematurely auto-switch to ChatUI at 50ms",
    );

    // 2. Folder-trust modal detected on screen (`Do you trust the files in this folder?`) -> NEVER ready even after 10s
    const trustBlocked = makeAgent({
      status: "blocked",
      statusKind: "permission",
      interaction: {
        kind: "permission",
        prompt: "Do you trust the files in this folder?",
        choices: [
          { key: "1", label: "Trust folder only (Taproom)", selected: true },
          { key: "2", label: "Trust parent folder (work_file/**)", selected: false },
        ],
        source: "terminal",
      },
    });
    assert.equal(
      isAgentReadyForAutoChatSwitch(trustBlocked, {
        nowMs: spawnMs + STARTUP_AUTO_CHAT_SETTLE_MS + 5_000,
        nonShellSinceMs: spawnMs,
      }),
      false,
      "Folder-trust permission prompt must block auto-switch to ChatUI",
    );

    // 3. If an auto-switched pane hits an unbound startup trust/auth gate before any session/turn exists, defer back to term!
    assert.equal(
      shouldDeferChatToTermForStartupGate(trustBlocked, true, "chat"),
      true,
      "Auto-switched pane hitting unbound startup trust gate must defer back to Terminal view",
    );
    assert.equal(
      shouldDeferChatToTermForStartupGate(trustBlocked, false, "chat"),
      false,
      "Must never override an explicit manual user choice to view ChatUI",
    );

    // 4. Once user confirms folder trust and either sessionKey binds OR startup settle elapses cleanly -> switches to ChatUI!
    const boundAfterTrust = makeAgent({ sessionKey: "codebuddy:01a286e5", status: "idle" });
    assert.equal(
      isAgentReadyForAutoChatSwitch(boundAfterTrust, { nowMs: spawnMs + 400, nonShellSinceMs: spawnMs }),
      true,
      "Bound sessionKey immediately qualifies for auto-switch to ChatUI",
    );
    const settledNonUniflo = makeAgent({ sessionKey: undefined, turn: 0, status: "idle" });
    assert.equal(
      isAgentReadyForAutoChatSwitch(settledNonUniflo, {
        nowMs: spawnMs + STARTUP_AUTO_CHAT_SETTLE_MS + 50,
        nonShellSinceMs: spawnMs,
      }),
      true,
      "Non-Uniflo CLI cleanly past startup settle window with zero trust/auth gate qualifies for auto-switch",
    );
  });

  test("PBT (300 runs): auto-switch readiness state machine never switches on shell/exited/blocked/interaction/subscreen or premature cold-start, and fires strictly once ready", () => {
    const genScenario = makeGen((rng) => {
      const hasSessionKey = rng.bool();
      const turn = rng.pick([0, 0, 1, 3]);
      const elapsedMs = rng.pick([0, 40, 600, STARTUP_AUTO_CHAT_SETTLE_MS - 1, STARTUP_AUTO_CHAT_SETTLE_MS, 4500]);
      const status = rng.pick(["idle", "working", "done", "blocked"] as const);
      const interactionKind = rng.pick([null, "permission", "auth", "question"] as const);
      const subscreen = rng.bool();
      const isShell = rng.pick([false, false, true]);
      const exitedToShell = rng.pick([false, false, true]);
      return {
        value: { hasSessionKey, turn, elapsedMs, status, interactionKind, subscreen, isShell, exitedToShell },
        children: () => [],
      };
    });

    assertProperty(
      genScenario,
      (s) => {
        const agent = makeAgent({
          isShell: s.isShell,
          exitedToShell: s.exitedToShell,
          status: s.status,
          turn: s.turn,
          ...(s.hasSessionKey ? { sessionKey: "claude:abc" } : {}),
          ...(s.subscreen ? { subscreen: "panel" } : {}),
          ...(s.interactionKind
            ? { interaction: { kind: s.interactionKind, prompt: "Do you trust?", source: "terminal" } }
            : {}),
        });
        const ready = isAgentReadyForAutoChatSwitch(agent, {
          nowMs: 10_000 + s.elapsedMs,
          nonShellSinceMs: 10_000,
        });

        if (s.isShell || s.exitedToShell || s.status === "blocked" || s.interactionKind !== null || s.subscreen) {
          assert.equal(ready, false, "Must NEVER auto-switch while shell, exited, blocked, interactive modal, or subscreen");
        } else if (s.hasSessionKey || s.turn > 0 || s.elapsedMs >= STARTUP_AUTO_CHAT_SETTLE_MS) {
          assert.equal(ready, true, "Must become ready once sessionKey/turn exists or startup settle window passes cleanly");
          assert.equal(shouldAutoSwitchShellToChat(false, ready, true, "term"), true);
        } else {
          assert.equal(ready, false, "Must wait during cold-start window when no sessionKey or completed turn exists yet");
        }
      },
      { name: "folder-trust-auto-chat-readiness-pbt", runs: 300 },
    );
  });
});
