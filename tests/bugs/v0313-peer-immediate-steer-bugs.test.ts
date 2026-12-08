/**
 * Permanent regression, race-safety, concurrency, and CLI end-to-end suite for v0.3.13
 * T3Code-grade Immediate Peer Steering (`steer_active`):
 *
 * - Busy `antigravity` (`agy`) peer receives `agent.peerMessage` -> sends envelope AND immediately
 *   fires `hc.keys(id, ["alt+m"])` WITHOUT calling `hc.interrupt`, returning `steered: true, steerMode: "steer_active"`.
 * - `--queue` (`queueOnly: true`) skips `alt+m` and leaves message queued (`steered: false, steerMode: "queued_after_turn"`).
 * - Busy `codex` (and `claude` / `omp` / `pi`) steers natively on Enter without sending `alt+m`
 *   (`steered: true, steerMode: "native_active"`).
 * - Unknown / non-steering harnesses NEVER receive unsolicited `alt+m` and NEVER interrupt tools
 *   (`steered: false, steerMode: "queued_after_turn"`).
 * - Explicit `interrupt: true` still interrupts cleanly without sending `alt+m` (`steerMode: "interrupted"`).
 * - Graceful degradation when `hc.keys(["alt+m"])` throws, target blocks/idles during settle, or `hc.send` fails.
 * - Strictly serialized concurrent peer messages (zero `send`/`alt+m` interleaving).
 * - End-to-end `hrp agents tell` / `hrp agents tell --queue` / `hrp agents --help` CLI & `hrpSkill` <= 40-line budget.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Agent, RpcParams, RpcResult } from "@herdr-pocket/protocol";
import { Host, type HostOptions } from "../../apps/hostd/src/host.ts";
import { renderHrpSkillBundle } from "../../apps/hostd/src/hrpSkill.ts";
import { controlAddress } from "../../apps/hostd/src/platform.ts";
import {
  PEER_STEER_POST_SEND_SETTLE_MS,
  decidePeerDeliveryMode,
  getHarnessPeerSteerCapability,
  peerRef,
} from "../../apps/hostd/src/peers.ts";
import { lineSplitter } from "../../apps/hostd/src/util.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const CLI_PATH = join(REPO_ROOT, "apps/hostd/src/cli.ts");

function runCli(args: string[], env: Record<string, string>): Promise<{ code: number; stdout: string; stderr: string }> {
  const cleanEnv: Record<string, string | undefined> = { ...process.env };
  for (const key of [
    "HERDR_POCKET_HOME",
    "HERDR_POCKET_AGENT_KEY",
    "HERDR_AGENT_KEY",
    "HERDR_POCKET_TERMINAL",
    "HC_TERMINAL_ID",
    "HC_TERMINAL",
    "HERDR_TERMINAL_ID",
    "HERDR_TERMINAL",
    "HERDR_PANE",
    "HERDR_POCKET_SESSION_KEY",
    "UNIFLO_SESSION_KEY",
  ]) {
    delete cleanEnv[key];
  }
  return new Promise((resolvePromise) => {
    execFile(
      process.execPath,
      [CLI_PATH, ...args],
      {
        cwd: REPO_ROOT,
        env: { ...cleanEnv, ...env },
        timeout: 15_000,
      },
      (err, stdout, stderr) => {
        const code = err && typeof (err as NodeJS.ErrnoException & { code?: number }).code === "number"
          ? ((err as NodeJS.ErrnoException & { code?: number }).code as number)
          : err
            ? 1
            : 0;
        resolvePromise({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
      },
    );
  });
}

interface PeerHostFixture {
  h: Host;
  a: Agent;
  events: string[];
  writes: string[];
  keyCalls: Array<{ id: string; keys: string[] }>;
  herdrWrites: string[];
  interrupts: { count: number };
}

function makeHostFixture(
  deviceId: string,
  opts: {
    harness?: string;
    status?: Agent["status"];
    source?: Agent["source"];
    localId?: string;
    programPid?: number;
    peerSteerSettleMs?: number;
  } = {},
): PeerHostFixture {
  const localId = opts.localId ?? "pane";
  const harness = opts.harness ?? "antigravity";
  const source = opts.source ?? "hc";
  const status = opts.status ?? "working";
  const programPid = opts.programPid ?? 4201;

  const hostOpts: HostOptions = {
    config: { deviceId, name: deviceId, token: "fixture", server: "http://localhost:9" },
    readOnly: false,
    autoStartUniflo: false,
    peerSteerSettleMs: opts.peerSteerSettleMs ?? 0,
    log: () => {},
  };
  const h = new Host(hostOpts);
  const a: Agent = {
    deviceId,
    key: `${deviceId}/${source}:${localId}`,
    localId,
    source,
    harness,
    status,
    isShell: false,
    updatedAt: 0,
    programPid,
    sessionKey: `${harness}:fixture-${localId}`,
  };
  const events: string[] = [];
  const writes: string[] = [];
  const keyCalls: Array<{ id: string; keys: string[] }> = [];
  const herdrWrites: string[] = [];
  const interrupts = { count: 0 };

  h.agents = [a];
  h["selfByKey"].set(a.key, a);
  h["selfByLocal"].set(a.localId, a);
  if (source === "hc") {
    h.hc.terminals.set(a.localId, {
      address: a.localId,
      foreground: { pid: programPid, name: harness },
      status: { state: status, app: harness },
    } as never);
  }
  h.hc.send = async (_id, text) => {
    events.push("send");
    writes.push(text);
  };
  h.hc.keys = async (id, keys) => {
    events.push(`keys:${keys.join(",")}`);
    keyCalls.push({ id, keys: [...keys] });
  };
  h.hc.list = async () => {};
  h.hc.interrupt = async () => {
    interrupts.count += 1;
    events.push("interrupt");
    a.status = "idle";
    const term = h.hc.terminals.get(a.localId);
    if (term?.status) term.status.state = "idle";
    return "stopped";
  };
  h.herdr.send = async (_id, text) => {
    events.push("herdr:send");
    herdrWrites.push(text);
  };
  h.herdr.keys = async () => {
    assert.fail("herdr.keys must never be invoked for peer auto-steer");
  };
  h.collect = () => h.agents;

  return { h, a, events, writes, keyCalls, herdrWrites, interrupts };
}

function wirePair(sender: Host, receiver: Host): void {
  sender.call = (async (to: string, method: string, params: RpcParams<"agent.peerMessage">) => {
    assert.equal(to, receiver.deviceId);
    assert.equal(method, "agent.peerMessage");
    let result: unknown;
    await receiver["handleRpc"]({ type: "rpc", id: "fixture-rpc", from: sender.deviceId, method, params }, (reply) => {
      assert.equal(reply.type, "rpc_result");
      if (reply.type === "rpc_result") {
        if (reply.error) throw new Error(reply.error.message);
        result = reply.result;
      }
    });
    return result;
  }) as Host["call"];
}

describe("v0.3.13 B-313-PEER-STEER: Capability Matrix & Delivery Mode Decision", () => {
  test("getHarnessPeerSteerCapability resolves canonical aliases accurately and returns defensive copies", () => {
    assert.equal(PEER_STEER_POST_SEND_SETTLE_MS, 120);

    for (const alias of ["antigravity", "agy", "ANTIGRAVITY", "antigravity-cli", "Antigravity CLI"]) {
      assert.deepEqual(getHarnessPeerSteerCapability(alias), {
        supportsActiveSteering: true,
        activeSteeringInterruptsTools: false,
        steerKey: "alt+m",
      });
    }

    for (const nativeHarness of ["codex", "codex-cli", "claude", "claude-code", "omp", "oh-my-pi", "pi", "pi-mono"]) {
      assert.deepEqual(getHarnessPeerSteerCapability(nativeHarness), {
        supportsActiveSteering: true,
        activeSteeringInterruptsTools: false,
        steerKey: null,
      });
    }

    for (const unknownOrNonSteer of ["gemini", "opencode", "aider", "goose", "unknown-tui", "", "   "]) {
      assert.deepEqual(getHarnessPeerSteerCapability(unknownOrNonSteer), {
        supportsActiveSteering: false,
        activeSteeringInterruptsTools: false,
        steerKey: null,
      });
    }

    // Mutating returned object must never poison subsequent lookups
    const mutated = getHarnessPeerSteerCapability("agy");
    mutated.steerKey = null;
    mutated.supportsActiveSteering = false;
    assert.equal(getHarnessPeerSteerCapability("agy").steerKey, "alt+m");
    assert.equal(getHarnessPeerSteerCapability("agy").supportsActiveSteering, true);
  });

  test("decidePeerDeliveryMode enforces T3Code steer_active and activeSteeringInterruptsTools invariants", () => {
    assert.equal(
      decidePeerDeliveryMode({ targetStatus: "idle", harness: "antigravity", source: "hc" }),
      "idle",
    );
    assert.equal(
      decidePeerDeliveryMode({ targetStatus: "done", harness: "antigravity", source: "hc", interrupt: true }),
      "idle",
    );
    assert.equal(
      decidePeerDeliveryMode({ targetStatus: "working", harness: "antigravity", source: "hc" }),
      "steer_active",
    );
    assert.equal(
      decidePeerDeliveryMode({ targetStatus: "working", harness: "agy", source: "hc", queueOnly: true }),
      "queued_after_turn",
    );
    assert.equal(
      decidePeerDeliveryMode({ targetStatus: "working", harness: "antigravity", source: "hc", interrupt: true }),
      "interrupted",
    );
    assert.equal(
      decidePeerDeliveryMode({
        targetStatus: "working",
        harness: "antigravity",
        source: "hc",
        interrupt: true,
        queueOnly: true,
      }),
      "interrupted",
    );
    assert.equal(
      decidePeerDeliveryMode({ targetStatus: "working", harness: "antigravity", source: "herdr" }),
      "queued_after_turn",
    );
    assert.equal(
      decidePeerDeliveryMode({ targetStatus: "working", harness: "codex", source: "hc" }),
      "native_active",
    );
    assert.equal(
      decidePeerDeliveryMode({ targetStatus: "working", harness: "codex", source: "hc", queueOnly: true }),
      "queued_after_turn",
    );
    assert.equal(
      decidePeerDeliveryMode({ targetStatus: "working", harness: "gemini", source: "hc" }),
      "queued_after_turn",
    );
    // T3Code hard safety rule: refuse auto-steer whenever activeSteeringInterruptsTools is true
    assert.equal(
      decidePeerDeliveryMode({
        targetStatus: "working",
        harness: "antigravity",
        source: "hc",
        capability: { supportsActiveSteering: true, activeSteeringInterruptsTools: true, steerKey: "alt+m" },
      }),
      "queued_after_turn",
    );
  });
});

describe("v0.3.13 B-313-PEER-STEER-01: Immediate Mid-Turn Peer Steering via agent.peerMessage", () => {
  test("image-4.png repro: busy antigravity/agy peer sends envelope and immediately fires alt+m WITHOUT interrupt", async () => {
    for (const targetHarness of ["antigravity", "agy"]) {
      const sender = makeHostFixture("sender", { harness: "claude", status: "idle" });
      const target = makeHostFixture("target", { harness: targetHarness, status: "working" });
      try {
        sender.h.remoteAgents.set(target.a.deviceId, [target.a]);
        target.h.remoteAgents.set(sender.a.deviceId, [sender.a]);
        wirePair(sender.h, target.h);
        wirePair(target.h, sender.h);

        const res = (await sender.h.peerControl({
          action: "tell",
          hint: { terminal: "pane" },
          target: target.a.key,
          text: "Urgent mid-turn steering update without killing active tools.",
        })) as RpcResult<"agent.peerMessage"> & { id: string };

        assert.equal(res.ok, true);
        assert.equal(res.delivery, "submitted");
        assert.equal(res.steered, true);
        assert.equal(res.steerMode, "steer_active");
        assert.equal(target.interrupts.count, 0, "must NEVER interrupt active tools");
        assert.deepEqual(target.events, ["send", "keys:alt+m"]);
        assert.deepEqual(target.keyCalls, [{ id: "pane", keys: ["alt+m"] }]);
        assert.equal(target.writes.length, 1);

        const env = JSON.parse(target.writes[0]!);
        assert.equal(env.type, "peer_message");
        assert.equal(env.id, res.id);
        assert.equal(env.from, sender.a.key);

        // Verify reply contract remains 100% backward compatible
        const replyRes = (await target.h.peerControl({
          action: "reply",
          hint: { terminal: "pane" },
          id: res.id,
          text: "Received mid-turn!",
        })) as RpcResult<"agent.peerMessage"> & { id: string };
        assert.equal(replyRes.ok, true);
        assert.equal(replyRes.delivery, "reply_received");
      } finally {
        sender.h.stop();
        target.h.stop();
      }
    }
  });

  test("honors configured peerSteerSettleMs delay between hc.send and hc.keys(['alt+m'])", async () => {
    const sender = makeHostFixture("sender", { harness: "antigravity", status: "idle" });
    const target = makeHostFixture("target", { harness: "antigravity", status: "working", peerSteerSettleMs: 30 });
    try {
      sender.h.remoteAgents.set(target.a.deviceId, [target.a]);
      target.h.remoteAgents.set(sender.a.deviceId, [sender.a]);
      wirePair(sender.h, target.h);

      let sendAt = 0;
      let keysAt = 0;
      target.h.hc.send = async (_id, text) => {
        sendAt = performance.now();
        target.writes.push(text);
      };
      target.h.hc.keys = async (id, keys) => {
        keysAt = performance.now();
        target.keyCalls.push({ id, keys: [...keys] });
      };

      const res = (await sender.h.peerControl({
        action: "tell",
        hint: { terminal: "pane" },
        target: target.a.key,
        text: "Check settle window",
      })) as RpcResult<"agent.peerMessage"> & { id: string };

      assert.equal(res.steered, true);
      assert.equal(res.steerMode, "steer_active");
      assert.ok(keysAt - sendAt >= 20, `expected settle delay >= 20ms, got ${(keysAt - sendAt).toFixed(1)}ms`);
    } finally {
      sender.h.stop();
      target.h.stop();
    }
  });

  test("queueOnly: true (--queue) skips alt+m and leaves message queued without interrupting", async () => {
    const sender = makeHostFixture("sender", { harness: "antigravity", status: "idle" });
    const target = makeHostFixture("target", { harness: "antigravity", status: "working" });
    try {
      sender.h.remoteAgents.set(target.a.deviceId, [target.a]);
      target.h.remoteAgents.set(sender.a.deviceId, [sender.a]);
      wirePair(sender.h, target.h);

      const res = (await sender.h.peerControl({
        action: "tell",
        hint: { terminal: "pane" },
        target: target.a.key,
        text: "Wait until your current turn finishes.",
        queueOnly: true,
      })) as RpcResult<"agent.peerMessage"> & { id: string };

      assert.equal(res.ok, true);
      assert.equal(res.delivery, "submitted");
      assert.equal(res.steered, false);
      assert.equal(res.steerMode, "queued_after_turn");
      assert.equal(target.interrupts.count, 0);
      assert.deepEqual(target.events, ["send"]);
      assert.deepEqual(target.keyCalls, []);
    } finally {
      sender.h.stop();
      target.h.stop();
    }
  });

  test("busy codex (and claude/omp/pi) returns steered: true, steerMode: native_active without firing alt+m", async () => {
    for (const harness of ["codex", "claude", "omp", "pi"]) {
      const sender = makeHostFixture("sender", { harness: "antigravity", status: "idle" });
      const target = makeHostFixture("target", { harness, status: "working" });
      try {
        sender.h.remoteAgents.set(target.a.deviceId, [target.a]);
        target.h.remoteAgents.set(sender.a.deviceId, [sender.a]);
        wirePair(sender.h, target.h);

        const res = (await sender.h.peerControl({
          action: "tell",
          hint: { terminal: "pane" },
          target: target.a.key,
          text: `Native steer check for ${harness}`,
        })) as RpcResult<"agent.peerMessage"> & { id: string };

        assert.equal(res.ok, true);
        assert.equal(res.delivery, "submitted");
        assert.equal(res.steered, true, `${harness} should report steered: true`);
        assert.equal(res.steerMode, "native_active", `${harness} should report native_active`);
        assert.equal(target.interrupts.count, 0);
        assert.deepEqual(target.keyCalls, [], `${harness} must never receive unsolicited alt+m`);
      } finally {
        sender.h.stop();
        target.h.stop();
      }
    }
  });

  test("non-steering harness (gemini) NEVER receives alt+m and NEVER interrupts running tools", async () => {
    const sender = makeHostFixture("sender", { harness: "antigravity", status: "idle" });
    const target = makeHostFixture("target", { harness: "gemini", status: "working" });
    try {
      sender.h.remoteAgents.set(target.a.deviceId, [target.a]);
      target.h.remoteAgents.set(sender.a.deviceId, [sender.a]);
      wirePair(sender.h, target.h);

      const res = (await sender.h.peerControl({
        action: "tell",
        hint: { terminal: "pane" },
        target: target.a.key,
        text: "Do not fire alt+m on gemini.",
      })) as RpcResult<"agent.peerMessage"> & { id: string };

      assert.equal(res.ok, true);
      assert.equal(res.delivery, "submitted");
      assert.equal(res.steered, false);
      assert.equal(res.steerMode, "queued_after_turn");
      assert.equal(target.interrupts.count, 0);
      assert.deepEqual(target.keyCalls, []);
      assert.equal(target.writes.length, 1);
    } finally {
      sender.h.stop();
      target.h.stop();
    }
  });

  test("busy antigravity over herdr source (non-hc) safely falls back to queued_after_turn without calling keys", async () => {
    const sender = makeHostFixture("sender", { harness: "antigravity", status: "idle" });
    const target = makeHostFixture("target", { harness: "antigravity", status: "working", source: "herdr" });
    try {
      sender.h.remoteAgents.set(target.a.deviceId, [target.a]);
      target.h.remoteAgents.set(sender.a.deviceId, [sender.a]);
      wirePair(sender.h, target.h);

      const res = (await sender.h.peerControl({
        action: "tell",
        hint: { terminal: "pane" },
        target: target.a.key,
        text: "Herdr-backed antigravity",
      })) as RpcResult<"agent.peerMessage"> & { id: string };

      assert.equal(res.ok, true);
      assert.equal(res.delivery, "submitted");
      assert.equal(res.steered, false);
      assert.equal(res.steerMode, "queued_after_turn");
      assert.equal(target.herdrWrites.length, 1);
      assert.deepEqual(target.keyCalls, []);
    } finally {
      sender.h.stop();
      target.h.stop();
    }
  });

  test("idle antigravity peer submits directly without firing alt+m and reports steerMode: idle", async () => {
    const sender = makeHostFixture("sender", { harness: "antigravity", status: "idle" });
    const target = makeHostFixture("target", { harness: "antigravity", status: "idle" });
    try {
      sender.h.remoteAgents.set(target.a.deviceId, [target.a]);
      target.h.remoteAgents.set(sender.a.deviceId, [sender.a]);
      wirePair(sender.h, target.h);

      const res = (await sender.h.peerControl({
        action: "tell",
        hint: { terminal: "pane" },
        target: target.a.key,
        text: "Start a fresh task.",
      })) as RpcResult<"agent.peerMessage"> & { id: string };

      assert.equal(res.ok, true);
      assert.equal(res.delivery, "submitted");
      assert.equal(res.steered, false);
      assert.equal(res.steerMode, "idle");
      assert.equal(target.interrupts.count, 0);
      assert.deepEqual(target.keyCalls, []);
      assert.equal(target.writes.length, 1);
    } finally {
      sender.h.stop();
      target.h.stop();
    }
  });

  test("explicit interrupt: true still interrupts cleanly without sending alt+m (steerMode: interrupted)", async () => {
    const sender = makeHostFixture("sender", { harness: "antigravity", status: "idle" });
    const target = makeHostFixture("target", { harness: "antigravity", status: "working" });
    try {
      sender.h.remoteAgents.set(target.a.deviceId, [target.a]);
      target.h.remoteAgents.set(sender.a.deviceId, [sender.a]);
      wirePair(sender.h, target.h);

      const res = (await sender.h.peerControl({
        action: "tell",
        hint: { terminal: "pane" },
        target: target.a.key,
        text: "Hard stop requested.",
        interrupt: true,
      })) as RpcResult<"agent.peerMessage"> & { id: string };

      assert.equal(res.ok, true);
      assert.equal(res.delivery, "submitted");
      assert.equal(res.steered, false);
      assert.equal(res.steerMode, "interrupted");
      assert.equal(target.interrupts.count, 1);
      assert.deepEqual(target.events, ["interrupt", "send"]);
      assert.deepEqual(target.keyCalls, []);
    } finally {
      sender.h.stop();
      target.h.stop();
    }
  });
});

describe("v0.3.13 B-313-PEER-STEER-02: Graceful Degradation, Race Safety & Concurrency", () => {
  test("if hc.keys(['alt+m']) throws, delivery still succeeds, inbox survives for reply, and reports steered: false", async () => {
    const sender = makeHostFixture("sender", { harness: "antigravity", status: "idle" });
    const target = makeHostFixture("target", { harness: "antigravity", status: "working" });
    try {
      sender.h.remoteAgents.set(target.a.deviceId, [target.a]);
      target.h.remoteAgents.set(sender.a.deviceId, [sender.a]);
      wirePair(sender.h, target.h);
      wirePair(target.h, sender.h);

      target.h.hc.keys = async () => {
        throw new Error("hc keys transient EPIPE");
      };

      const secretBody = "PRIVATE_PEER_CONTENT_DO_NOT_LOG";
      const res = (await sender.h.peerControl({
        action: "tell",
        hint: { terminal: "pane" },
        target: target.a.key,
        text: secretBody,
      })) as RpcResult<"agent.peerMessage"> & { id: string };

      assert.equal(res.ok, true);
      assert.equal(res.delivery, "submitted");
      assert.equal(res.steered, false);
      assert.equal(res.steerMode, "queued_after_turn");
      assert.equal(target.writes.length, 1);

      // Verify warning logged without leaking peer message content
      const recentLogs = target.h.logs.take(50);
      const steerWarn = recentLogs.find((e) => e.kind === "peer" && /alt\+m/.test(e.msg));
      assert.ok(steerWarn, "must log warning when alt+m active-steer chord fails");
      assert.equal(JSON.stringify(recentLogs).includes(secretBody), false, "peer message text must never leak into logs");

      // Inbound ticket must remain registered so target can still reply cleanly
      await target.h.peerControl({
        action: "reply",
        hint: { terminal: "pane" },
        id: res.id,
        text: "Still got your queued message.",
      });
      assert.deepEqual(
        await sender.h.peerControl({ action: "status", hint: { terminal: "pane" }, id: res.id }),
        { reply: "Still got your queued message." },
      );
    } finally {
      sender.h.stop();
      target.h.stop();
    }
  });

  test("if target becomes blocked during settle window, alt+m is NOT fired into approval prompt", async () => {
    const sender = makeHostFixture("sender", { harness: "antigravity", status: "idle" });
    const target = makeHostFixture("target", { harness: "antigravity", status: "working", peerSteerSettleMs: 10 });
    try {
      sender.h.remoteAgents.set(target.a.deviceId, [target.a]);
      target.h.remoteAgents.set(sender.a.deviceId, [sender.a]);
      wirePair(sender.h, target.h);

      target.h.hc.send = async (_id, text) => {
        target.writes.push(text);
        // Simulate target popping a permission approval prompt right after paste
        target.a.status = "blocked";
        const term = target.h.hc.terminals.get(target.a.localId);
        if (term?.status) term.status.state = "blocked";
      };

      const res = (await sender.h.peerControl({
        action: "tell",
        hint: { terminal: "pane" },
        target: target.a.key,
        text: "Check race with approval dialog",
      })) as RpcResult<"agent.peerMessage"> & { id: string };

      assert.equal(res.ok, true);
      assert.equal(res.delivery, "submitted");
      assert.equal(res.steered, false);
      assert.equal(res.steerMode, "queued_after_turn");
      assert.deepEqual(target.keyCalls, [], "must never fire alt+m after target enters blocked state");
    } finally {
      sender.h.stop();
      target.h.stop();
    }
  });

  test("if target becomes idle during settle window, alt+m is skipped and steerMode reports idle", async () => {
    const sender = makeHostFixture("sender", { harness: "antigravity", status: "idle" });
    const target = makeHostFixture("target", { harness: "antigravity", status: "working", peerSteerSettleMs: 10 });
    try {
      sender.h.remoteAgents.set(target.a.deviceId, [target.a]);
      target.h.remoteAgents.set(sender.a.deviceId, [sender.a]);
      wirePair(sender.h, target.h);

      target.h.hc.send = async (_id, text) => {
        target.writes.push(text);
        // Simulate turn finishing right as the prompt landed
        target.a.status = "idle";
        const term = target.h.hc.terminals.get(target.a.localId);
        if (term?.status) term.status.state = "idle";
      };

      const res = (await sender.h.peerControl({
        action: "tell",
        hint: { terminal: "pane" },
        target: target.a.key,
        text: "Turn just completed",
      })) as RpcResult<"agent.peerMessage"> & { id: string };

      assert.equal(res.ok, true);
      assert.equal(res.delivery, "submitted");
      assert.equal(res.steered, false);
      assert.equal(res.steerMode, "idle");
      assert.deepEqual(target.keyCalls, [], "must skip unnecessary alt+m when target is already idle");
    } finally {
      sender.h.stop();
      target.h.stop();
    }
  });

  test("if hc.send fails, peerMessage rejects, forgets inbound ticket, and never fires alt+m", async () => {
    const sender = makeHostFixture("sender", { harness: "antigravity", status: "idle" });
    const target = makeHostFixture("target", { harness: "antigravity", status: "working" });
    try {
      target.h.remoteAgents.set(sender.a.deviceId, [sender.a]);
      target.h.hc.send = async () => {
        throw new Error("terminal paste failed");
      };

      const id = randomUUID();
      await assert.rejects(
        target.h["handlers"]["agent.peerMessage"](
          { id, from: peerRef(sender.a), to: peerRef(target.a), text: "will fail" },
          sender.a.deviceId,
        ),
        /terminal paste failed/,
      );
      assert.deepEqual(target.keyCalls, [], "must never fire alt+m when hc.send failed");
      assert.throws(() => target.h["peerInbox"].lookup(id, peerRef(target.a)), /unknown peer message/);
    } finally {
      sender.h.stop();
      target.h.stop();
    }
  });

  test("concurrent burst of 12 peerMessages serializes send + alt+m strictly without interleaving", async () => {
    const sender = makeHostFixture("sender", { harness: "antigravity", status: "idle" });
    const target = makeHostFixture("target", { harness: "antigravity", status: "working", peerSteerSettleMs: 5 });
    try {
      sender.h.remoteAgents.set(target.a.deviceId, [target.a]);
      target.h.remoteAgents.set(sender.a.deviceId, [sender.a]);
      wirePair(sender.h, target.h);

      const timeline: string[] = [];
      let seq = 0;
      target.h.hc.send = async (_id, text) => {
        const parsed = JSON.parse(text) as { text: string };
        const n = ++seq;
        timeline.push(`send:${parsed.text}`);
        await new Promise((r) => setTimeout(r, (n % 3) * 2));
      };
      target.h.hc.keys = async (_id, keys) => {
        timeline.push(`keys:${keys.join(",")}`);
      };

      const count = 12;
      const results = await Promise.all(
        Array.from({ length: count }, (_, i) =>
          sender.h.peerControl({
            action: "tell",
            hint: { terminal: "pane" },
            target: target.a.key,
            text: `burst-${i}`,
          }) as Promise<RpcResult<"agent.peerMessage"> & { id: string }>,
        ),
      );

      assert.equal(results.length, count);
      for (const r of results) {
        assert.equal(r.ok, true);
        assert.equal(r.delivery, "submitted");
        assert.equal(r.steered, true);
        assert.equal(r.steerMode, "steer_active");
      }
      assert.equal(timeline.length, count * 2);
      for (let i = 0; i < count; i += 1) {
        assert.match(timeline[i * 2]!, /^send:burst-\d+$/, `step ${i * 2} must be send`);
        assert.equal(timeline[i * 2 + 1], "keys:alt+m", `step ${i * 2 + 1} must immediately pair alt+m`);
      }
    } finally {
      sender.h.stop();
      target.h.stop();
    }
  });
});

describe("v0.3.13 B-313-PEER-STEER: End-to-End CLI (`hrp agents tell [--queue]`) & Skill Budget", () => {
  test("hrp agents tell auto-steers by default, --queue opts out, and help/skill document both cleanly", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "hrp-peer-steer-cli-"));
    const sockPath = controlAddress(tmpDir);
    const host = new Host({
      config: { deviceId: "local-dev", name: "local-dev", token: "fixture", server: "http://localhost:9" },
      readOnly: false,
      autoStartUniflo: false,
      peerSteerSettleMs: 0,
      log: () => {},
    });

    const selfAgent: Agent = {
      deviceId: "local-dev",
      key: "local-dev/hc:self-pane",
      localId: "self-pane",
      source: "hc",
      harness: "antigravity",
      status: "idle",
      isShell: false,
      updatedAt: 0,
      programPid: 1001,
      sessionKey: "antigravity:self",
    };
    const busyPeer: Agent = {
      deviceId: "local-dev",
      key: "local-dev/hc:peer-pane",
      localId: "peer-pane",
      source: "hc",
      harness: "antigravity",
      status: "working",
      isShell: false,
      updatedAt: 0,
      programPid: 1002,
      sessionKey: "antigravity:peer",
    };

    const keyCalls: Array<{ id: string; keys: string[] }> = [];
    const sendCalls: Array<{ id: string; text: string }> = [];
    host.agents = [selfAgent, busyPeer];
    host["selfByKey"].set(selfAgent.key, selfAgent);
    host["selfByLocal"].set(selfAgent.localId, selfAgent);
    host["selfByKey"].set(busyPeer.key, busyPeer);
    host["selfByLocal"].set(busyPeer.localId, busyPeer);
    host.hc.terminals.set(selfAgent.localId, {
      address: selfAgent.localId,
      foreground: { pid: 1001, name: "agy" },
      status: { state: "idle", app: "antigravity" },
    } as never);
    host.hc.terminals.set(busyPeer.localId, {
      address: busyPeer.localId,
      foreground: { pid: 1002, name: "agy" },
      status: { state: "working", app: "antigravity" },
    } as never);
    host.hc.send = async (id, text) => {
      sendCalls.push({ id, text });
    };
    host.hc.keys = async (id, keys) => {
      keyCalls.push({ id, keys: [...keys] });
    };
    host.hc.list = async () => {};
    host.collect = () => host.agents;

    const server = createServer((sock) => {
      sock.on(
        "data",
        lineSplitter(async (line) => {
          let req: any;
          try {
            req = JSON.parse(line);
          } catch {
            return;
          }
          try {
            if (req.op === "peer") {
              const result = await host.peerControl(req);
              sock.end(`${JSON.stringify({ ok: true, result })}\n`);
            } else {
              sock.end(`${JSON.stringify({ ok: false, error: "unsupported op" })}\n`);
            }
          } catch (e) {
            sock.end(`${JSON.stringify({ ok: false, error: (e as Error).message })}\n`);
          }
        }),
      );
      sock.on("error", () => {});
    });

    await new Promise<void>((r) => server.listen(sockPath, r));
    const cliEnv = {
      HERDR_POCKET_HOME: tmpDir,
      HERDR_TERMINAL: "self-pane",
    };

    try {
      // 1. Default `hrp agents tell` auto-steers busy Antigravity peer immediately
      const steerRun = await runCli(["agents", "tell", "--json", busyPeer.key, "Steer", "right", "now"], cliEnv);
      assert.equal(steerRun.code, 0, `expected exit 0, stderr=${steerRun.stderr}`);
      const steerJson = JSON.parse(steerRun.stdout) as { ok: boolean; data: RpcResult<"agent.peerMessage"> & { id: string } };
      assert.equal(steerJson.ok, true);
      assert.equal(steerJson.data.delivery, "submitted");
      assert.equal(steerJson.data.steered, true);
      assert.equal(steerJson.data.steerMode, "steer_active");
      assert.equal(sendCalls.length, 1);
      assert.deepEqual(keyCalls, [{ id: "peer-pane", keys: ["alt+m"] }]);

      // 2. Opt-out `hrp agents tell --json --queue` leaves message queued without firing alt+m
      const queueRun = await runCli(["agents", "tell", "--json", "--queue", busyPeer.key, "Wait", "for", "turn"], cliEnv);
      assert.equal(queueRun.code, 0, `expected exit 0, stderr=${queueRun.stderr}`);
      const queueJson = JSON.parse(queueRun.stdout) as { ok: boolean; data: RpcResult<"agent.peerMessage"> & { id: string } };
      assert.equal(queueJson.ok, true);
      assert.equal(queueJson.data.delivery, "submitted");
      assert.equal(queueJson.data.steered, false);
      assert.equal(queueJson.data.steerMode, "queued_after_turn");
      assert.equal(sendCalls.length, 2);
      assert.equal(keyCalls.length, 1, "--queue must not fire alt+m");

      // 2b. Default non-envelope `hrp agents tell --queue` also works cleanly
      const plainQueueRun = await runCli(["agents", "tell", "--queue", busyPeer.key, "Plain", "queue"], cliEnv);
      assert.equal(plainQueueRun.code, 0, `expected exit 0, stderr=${plainQueueRun.stderr}`);
      const plainQueueJson = JSON.parse(plainQueueRun.stdout) as RpcResult<"agent.peerMessage"> & { id: string };
      assert.equal(plainQueueJson.delivery, "submitted");
      assert.equal(plainQueueJson.steered, false);
      assert.equal(plainQueueJson.steerMode, "queued_after_turn");
      assert.equal(sendCalls.length, 3);
      assert.equal(keyCalls.length, 1, "plain --queue must not fire alt+m");

      // 3. Help output documents --queue and auto-steer
      const helpRun = await runCli(["agents", "--help"], cliEnv);
      assert.equal(helpRun.code, 0);
      assert.match(helpRun.stdout, /--queue/);
      assert.match(helpRun.stdout, /auto-steers/i);

      // 4. Dynamic Skill index stays strictly <= 40 lines and platform reference documents --queue
      const bundle = renderHrpSkillBundle();
      assert.ok(bundle.lines <= 40, `SKILL.md must stay <= 40 lines (got ${bundle.lines})`);
      assert.match(bundle.references["reference/platform.md"] ?? "", /--queue/);
      assert.match(bundle.references["reference/platform.md"] ?? "", /auto-steers/i);
    } finally {
      server.close();
      host.stop();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
