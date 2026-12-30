import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Agent } from "@herdr-pocket/protocol";
import { interactiveAgentPtyArgv } from "../src/agentPty.ts";
import { HcAdapter, type HcTerminal } from "../src/hc.ts";
import { HC_DONE_PREVIEW_MAX_CHARS, extractHcCompletionMeta, normalizeDonePreview } from "../src/hcCompletionMeta.ts";
import { Host } from "../src/host.ts";

function makeTerm(overrides: Partial<HcTerminal> = {}): HcTerminal {
  return {
    address: "t1",
    state: "live",
    argv: ["claude"],
    cwd: "/workspace/demo",
    status: { app: "claude-code", state: "done", msg: "已完成 PR 检查与单测验证" },
    status_ms: 1_700_000_000_000,
    turn: 5,
    labels: {},
    foreground: { pid: 4242, argv: ["claude"], cwd: "/workspace/demo" },
    ...overrides,
  };
}

test("T-081A: unread done (herdr.seen < turn or missing) emits status='done', lastTurnDone=true, and normalized preview", () => {
  const unreadMissingSeen = makeTerm({
    turn: 5,
    labels: {},
    status: { app: "claude-code", state: "done", msg: "  修复了状态丢失\n  并跑通全部回归  " },
  });
  assert.equal(HcAdapter.status(unreadMissingSeen), "done");
  const agentA = HcAdapter.toAgent(unreadMissingSeen, "dev-1");
  assert.equal(agentA.status, "done");
  assert.equal(agentA.lastTurnDone, true);
  assert.equal(agentA.preview, "修复了状态丢失 并跑通全部回归");
  assert.equal(agentA.statusNote, undefined, "done terminal must not populate blocked-only statusNote");

  const unreadOlderSeen = makeTerm({
    turn: 5,
    labels: { "herdr.seen": "4" },
    status: { app: "codex", state: "done", msg: "A".repeat(220) },
  });
  assert.equal(HcAdapter.status(unreadOlderSeen), "done");
  const agentB = HcAdapter.toAgent(unreadOlderSeen, "dev-1");
  assert.equal(agentB.status, "done");
  assert.equal(agentB.lastTurnDone, true);
  assert.ok(agentB.preview);
  assert.equal(Array.from(agentB.preview).length, HC_DONE_PREVIEW_MAX_CHARS);
  assert.ok(agentB.preview.endsWith("…"));
});

test("T-081A: seen done (herdr.seen >= turn) preserves status='idle' contract while emitting lastTurnDone=true and preview", () => {
  const seenEqual = makeTerm({
    turn: 5,
    labels: { "herdr.seen": "5" },
    status: { app: "claude-code", state: "done", msg: "所有构建任务已通过" },
  });
  // Strict backward-compatibility contract: HcAdapter.status MUST remain "idle" when seen >= turn.
  assert.equal(HcAdapter.status(seenEqual), "idle");
  const agent = HcAdapter.toAgent(seenEqual, "dev-1");
  assert.equal(agent.status, "idle");
  assert.equal(agent.lastTurnDone, true);
  assert.equal(agent.preview, "所有构建任务已通过");

  const seenEmptyMsg = makeTerm({
    turn: 2,
    labels: { "herdr.seen": "3" },
    status: { app: "codex", state: "done", msg: "   \n\t  " },
  });
  const agentEmpty = HcAdapter.toAgent(seenEmptyMsg, "dev-1");
  assert.equal(agentEmpty.status, "idle");
  assert.equal(agentEmpty.lastTurnDone, true);
  assert.equal(agentEmpty.preview, undefined);
});

test("T-081A: idle, working, blocked, exitedToShell, and returnedShell never emit lastTurnDone or fallback preview", () => {
  const idle = HcAdapter.toAgent(
    makeTerm({ status: { app: "claude-code", state: "idle", msg: "stale text" } }),
    "dev-1",
  );
  assert.equal(idle.status, "idle");
  assert.equal(idle.lastTurnDone, undefined);
  assert.equal(idle.preview, undefined);

  const working = HcAdapter.toAgent(
    makeTerm({ status: { app: "claude-code", state: "working", msg: "Running tests..." } }),
    "dev-1",
  );
  assert.equal(working.status, "working");
  assert.equal(working.lastTurnDone, undefined);
  assert.equal(working.preview, undefined);

  const blocked = HcAdapter.toAgent(
    makeTerm({ status: { app: "claude-code", state: "blocked", kind: "permission", msg: "Allow bash?" } }),
    "dev-1",
  );
  assert.equal(blocked.status, "blocked");
  assert.equal(blocked.lastTurnDone, undefined);
  assert.equal(blocked.preview, undefined);
  assert.equal(blocked.statusNote, "Allow bash?");

  // Returned to interactive shell after an agent exited (real interactiveAgentPtyArgv wrapper + owner zsh pid)
  const exited = HcAdapter.toAgent(
    makeTerm({
      pid: 5555,
      argv: interactiveAgentPtyArgv(["claude"], "darwin", "/bin/zsh"),
      foreground: { pid: 5555, argv: ["/bin/zsh", "-i"], cwd: "/workspace/demo" },
      status: { app: "claude-code", state: "done", msg: "Old completion summary" },
    }),
    "dev-1",
  );
  assert.equal(exited.exitedToShell, true);
  assert.equal(exited.status, "idle");
  assert.equal(exited.lastTurnDone, undefined);
  assert.equal(exited.preview, undefined);

  // Explicit exitedToShell flag in pure helper also blocks stale done metadata
  assert.deepEqual(extractHcCompletionMeta(makeTerm(), true), {});
  assert.equal(normalizeDonePreview(undefined), undefined);
  assert.equal(normalizeDonePreview("   "), undefined);
});

test("T-081A: Host.collect prefers Uniflo preview when present, falls back to hc status.msg when Uniflo preview is empty, and clears lastTurnDone on quietRestored", () => {
  const dir = mkdtempSync(join(tmpdir(), "hp-t081-host-"));
  const host = new Host({
    config: {
      server: "https://pocket.example.com",
      deviceId: "dev-host",
      token: "tok-test",
      name: "DemoMac",
    },
    readOnly: true,
    autoStartUniflo: false,
    directBootstrapPath: null,
    restoreStatePath: join(dir, "restore.json"),
  });

  try {
    const tWithUniflo = makeTerm({
      address: "t1",
      turn: 4,
      labels: { "herdr.seen": "4" },
      status: { app: "claude-code", state: "done", msg: "hc 兜底摘要 1" },
      foreground: { pid: 1001, argv: ["claude"], cwd: "/workspace/proj-a" },
    });
    const tEmptyUniflo = makeTerm({
      address: "t2",
      turn: 6,
      labels: { "herdr.seen": "6" },
      status: { app: "codex", state: "done", msg: "hc 完成摘要：已修复接口超时" },
      foreground: { pid: 1002, argv: ["codex"], cwd: "/workspace/proj-b" },
    });
    const tQuietRestored = makeTerm({
      address: "t3",
      turn: 3,
      labels: {},
      status: { app: "claude-code", state: "done", msg: "历史静默恢复的旧完成态" },
      foreground: { pid: 1003, argv: ["claude"], cwd: "/workspace/proj-c" },
    });

    const hcMap = (host as unknown as { hc: { terminals: Map<string, HcTerminal> } }).hc.terminals;
    hcMap.set("t1", tWithUniflo);
    hcMap.set("t2", tEmptyUniflo);
    hcMap.set("t3", tQuietRestored);

    // Mark t3 as quietly restored in the background
    (host as unknown as { quietRestoredByAddr: Map<string, { harness: string; syncedSeenTurn?: number }> }).quietRestoredByAddr.set(
      "t3",
      { harness: "claude-code" },
    );

    // Stub uniflo.enrich: t1 gets a real Uniflo preview; t2 gets a matched session with undefined preview (like uniflo.ts:3456).
    (host as unknown as { uniflo: { enrich: (list: Agent[]) => Agent[] } }).uniflo.enrich = (list: Agent[]) =>
      list.map((a) => {
        if (a.localId === "t1") return { ...a, sessionKey: "uniflo:s1", preview: "Uniflo 真实首条提问摘要" };
        if (a.localId === "t2") return { ...a, sessionKey: "uniflo:s2", preview: undefined };
        return a;
      });

    const collected = host.collect();
    const byLocal = new Map(collected.map((a) => [a.localId, a]));

    const a1 = byLocal.get("t1");
    assert.ok(a1);
    assert.equal(a1.status, "idle");
    assert.equal(a1.lastTurnDone, true);
    assert.equal(a1.preview, "Uniflo 真实首条提问摘要", "real Uniflo preview must take precedence over hc status.msg");

    const a2 = byLocal.get("t2");
    assert.ok(a2);
    assert.equal(a2.status, "idle");
    assert.equal(a2.lastTurnDone, true);
    assert.equal(a2.preview, "hc 完成摘要：已修复接口超时", "hc status.msg preview must survive when Uniflo session has empty preview");

    const a3 = byLocal.get("t3");
    assert.ok(a3);
    assert.equal(a3.status, "idle");
    assert.equal(a3.restoredQuiet, true);
    assert.equal(a3.lastTurnDone, undefined, "quietly restored historical terminal must clear lastTurnDone");
  } finally {
    host.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
