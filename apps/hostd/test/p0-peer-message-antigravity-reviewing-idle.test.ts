/**
 * Permanent P0 Regression Suite (`v0.3.46-beta.11` Track 1.3):
 *
 * Verifies that `hcTargetGuard` (`assertHcTargetAcceptsInput`) trusts ONLY calibrated
 * `live.status` (never bypassing false-block demotion with raw `HcAdapter.status(term)`),
 * and cleanly distinguishes foreground PID change (`foreground agent changed`) from
 * genuine interactive blocking (`agent is blocked awaiting user interaction`).
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, test } from "node:test";
import type { Agent, RpcParams, RpcResult } from "@herdr-pocket/protocol";
import { HcAdapter, type HcTerminal } from "../src/hc.ts";
import {
  HC_TARGET_BLOCKED_MESSAGE,
  HC_TARGET_FOREGROUND_CHANGED_MESSAGE,
  OPERATOR_TARGET_GUARD_MESSAGES,
  assertHcTargetAcceptsInput,
} from "../src/hcTargetGuard.ts";
import { Host } from "../src/host.ts";
import { peerRef } from "../src/peers.ts";

const AGY_REVIEWING_IDLE_SCREEN = [
  "Finished implementing the patch and verified tests.",
  "1 artifact · /artifact to review",
  "──────────────────────────────────────────────────────────",
  ">",
  "──────────────────────────────────────────────────────────",
  "gemini-3-pro · 12% ctx · reviewing",
].join("\n");

const AGY_REAL_APPROVAL_SCREEN = [
  "Run shell command: rm -rf ./build",
  "Do you want to proceed?",
  "  ❯ 1. Yes",
  "    2. No",
  "──────────────────────────────────────────────────────────",
  "gemini-3-pro · 12% ctx · waiting",
].join("\n");

function makeAntigravityTerminal(opts: {
  address: string;
  name: string;
  pid: number;
  rawBlocked: boolean;
}): HcTerminal {
  return {
    address: opts.address,
    name: opts.name,
    title: opts.name,
    cwd: "/workspace/demo",
    turn: 2,
    foreground: { pid: opts.pid, name: "antigravity", argv: ["agy"] },
    status: opts.rawBlocked
      ? { app: "antigravity", state: "blocked", kind: "permission", msg: "Approve plan" }
      : { app: "antigravity", state: "idle" },
    status_ms: 1_700_000_000_000,
    labels: { "herdr.seen": "2" },
  };
}

function makeHostFixture(opts: {
  deviceId: string;
  address: string;
  name: string;
  harness: string;
  pid: number;
  rawBlocked?: boolean;
  screenText?: string;
}) {
  const writes: string[] = [];
  let currentScreen = opts.screenText ?? "";

  const h = new Host({
    config: {
      server: "http://127.0.0.1:1",
      token: "test-token",
      deviceId: opts.deviceId,
      name: opts.deviceId,
      autoResume: false,
    },
    log: () => {},
  });

  const terminal: HcTerminal =
    opts.harness === "antigravity"
      ? makeAntigravityTerminal({
          address: opts.address,
          name: opts.name,
          pid: opts.pid,
          rawBlocked: opts.rawBlocked ?? false,
        })
      : {
          address: opts.address,
          name: opts.name,
          title: opts.name,
          cwd: "/workspace/demo",
          turn: 1,
          foreground: { pid: opts.pid, name: opts.harness, argv: [opts.harness] },
          status: opts.rawBlocked
            ? { app: opts.harness, state: "blocked", kind: "permission" }
            : { app: opts.harness, state: "idle" },
          status_ms: 1_700_000_000_000,
        };

  h.hc.terminals.set(opts.address, terminal);
  h.hc.snapshotWithMeta = async () => ({
    ansi: currentScreen,
    text: currentScreen,
    cols: 120,
    rows: 40,
    altScreen: false,
  });
  h.hc.read = async () => ({ text: currentScreen, cols: 120, rows: 40 });
  h.hc.snapshotText = async () => currentScreen;
  h.hc.send = async (_id, text, _enter, sendOpts) => {
    sendOpts?.checkTarget?.();
    writes.push(text);
  };
  h.hc.keys = async () => {};

  const collectAndCalibrate = async (): Promise<Agent> => {
    h.agents = h["collect"]();
    await h["refreshScreenQueues"]();
    h.agents = h["collect"]();
    const found = h.agents.find((a) => a.localId === opts.address);
    assert.ok(found, `Expected agent ${opts.address} in host.agents`);
    return found;
  };

  return {
    h,
    terminal,
    writes,
    setScreen(next: string) {
      currentScreen = next;
    },
    collectAndCalibrate,
  };
}

async function invokeRpc<M extends "agent.peerMessage" | "agent.operatorMessage">(
  host: Host,
  fromDevice: string,
  method: M,
  params: RpcParams<M>,
): Promise<RpcResult<M>> {
  let result: unknown;
  let error: { code: string; message: string } | undefined;
  await host["handleRpc"](
    { type: "rpc", id: randomUUID(), from: fromDevice, method, params },
    (reply) => {
      if (reply.type === "rpc_result") {
        if (reply.error) error = reply.error;
        else result = reply.result;
      }
    },
  );
  if (error) {
    const err = new Error(error.message) as Error & { code?: string };
    err.code = error.code;
    throw err;
  }
  return result as RpcResult<M>;
}

function wirePeerCalls(from: Host, to: Host) {
  from.call = (async (targetDevice: string, method: string, params: RpcParams<"agent.peerMessage">) => {
    assert.equal(targetDevice, to.deviceId);
    return invokeRpc(to, from.deviceId, method as "agent.peerMessage", params);
  }) as Host["call"];
}

describe("P0 Hostd: Antigravity ctx · reviewing idle calibration vs real approval block & PID change", () => {
  test("calibrates raw hc blocked -> idle on ctx · reviewing and delivers peerMessage, peerMessage(reply), and operatorMessage", async () => {
    const agyHost = makeHostFixture({
      deviceId: "dev-agy",
      address: "pane-agy",
      name: "agy-reviewer",
      harness: "antigravity",
      pid: 4101,
      rawBlocked: true,
      screenText: AGY_REVIEWING_IDLE_SCREEN,
    });
    const peerHost = makeHostFixture({
      deviceId: "dev-peer",
      address: "pane-peer",
      name: "codex-worker",
      harness: "codex",
      pid: 4202,
      rawBlocked: false,
      screenText: "",
    });

    try {
      // Confirm raw hc STILL reports "blocked" while calibrated live Agent status is demoted!
      assert.equal(HcAdapter.status(agyHost.terminal), "blocked");
      const agyAgent = await agyHost.collectAndCalibrate();
      const peerAgent = await peerHost.collectAndCalibrate();
      assert.notEqual(agyAgent.status, "blocked", "ctx · reviewing + idle '>' must demote calibrated status");
      assert.equal(HcAdapter.status(agyHost.terminal), "blocked", "raw hc status remains blocked");

      agyHost.h.remoteAgents.set(peerHost.h.deviceId, [peerAgent]);
      peerHost.h.remoteAgents.set(agyHost.h.deviceId, [agyAgent]);
      wirePeerCalls(agyHost.h, peerHost.h);
      wirePeerCalls(peerHost.h, agyHost.h);

      // 1. agent.peerMessage (peer -> Antigravity reviewing idle) MUST succeed
      const sendRes = (await peerHost.h.peerControl({
        action: "tell",
        hint: { terminal: "pane-peer" },
        target: agyAgent.key,
        text: "Please review the Track 1 patch.",
      })) as RpcResult<"agent.peerMessage"> & { id: string };
      assert.equal(sendRes.ok, true);
      assert.equal(agyHost.writes.length, 1);
      assert.match(agyHost.writes[0]!, /Please review the Track 1 patch/);

      // 2. agent.peerMessage(reply) (Antigravity asks peer, peer replies back into Antigravity) MUST succeed
      const askRes = (await agyHost.h.peerControl({
        action: "tell",
        hint: { terminal: "pane-agy" },
        target: peerAgent.key,
        text: "Run verification suite.",
      })) as RpcResult<"agent.peerMessage"> & { id: string };
      assert.equal(askRes.ok, true);

      const replyRes = (await peerHost.h.peerControl({
        action: "reply",
        hint: { terminal: "pane-peer" },
        id: askRes.id,
        text: "Verification suite passed 100%.",
      })) as RpcResult<"agent.peerMessage">;
      assert.equal(replyRes.ok, true);
      assert.equal(replyRes.delivery, "reply_received");
      assert.equal(agyHost.writes.length, 2, "reply envelope MUST be delivered into reviewing-idle Antigravity terminal");
      const replyEnv = JSON.parse(agyHost.writes[1]!);
      assert.equal(replyEnv.type, "peer_reply");
      assert.equal(replyEnv.text, "Verification suite passed 100%.");

      // 3. agent.operatorMessage (operator -> Antigravity reviewing idle) MUST succeed
      const opRes = await invokeRpc(agyHost.h, "viewer-1", "agent.operatorMessage", {
        target: peerRef(agyAgent),
        text: "Proceed to final check.",
      });
      assert.equal(opRes.ok, true);
      assert.equal(opRes.delivery, "submitted");
      assert.equal(agyHost.writes.length, 3);
      assert.equal(agyHost.writes[2], "Proceed to final check.");
    } finally {
      agyHost.h.stop();
      peerHost.h.stop();
    }
  });

  test("strictly rejects genuine approval prompt ('Do you want to proceed?') across peerMessage, reply, and operatorMessage", async () => {
    const agyHost = makeHostFixture({
      deviceId: "dev-agy-blk",
      address: "pane-agy",
      name: "agy-blocked",
      harness: "antigravity",
      pid: 5101,
      rawBlocked: true,
      screenText: AGY_REAL_APPROVAL_SCREEN,
    });
    const peerHost = makeHostFixture({
      deviceId: "dev-peer-blk",
      address: "pane-peer",
      name: "codex-peer",
      harness: "codex",
      pid: 5202,
      rawBlocked: false,
    });

    try {
      const agyAgent = await agyHost.collectAndCalibrate();
      const peerAgent = await peerHost.collectAndCalibrate();
      assert.equal(agyAgent.status, "blocked", "Real approval prompt must stay blocked");

      agyHost.h.remoteAgents.set(peerHost.h.deviceId, [peerAgent]);
      peerHost.h.remoteAgents.set(agyHost.h.deviceId, [agyAgent]);
      wirePeerCalls(agyHost.h, peerHost.h);
      wirePeerCalls(peerHost.h, agyHost.h);

      // 1. agent.peerMessage (send) MUST reject with blocked message
      await assert.rejects(
        () =>
          peerHost.h.peerControl({
            action: "tell",
            hint: { terminal: "pane-peer" },
            target: agyAgent.key,
            text: "Should be blocked",
          }),
        new RegExp(HC_TARGET_BLOCKED_MESSAGE),
      );
      assert.equal(agyHost.writes.length, 0);

      // 2. agent.operatorMessage MUST reject with conflict + clear Chinese operator toast copy
      await assert.rejects(
        () =>
          invokeRpc(agyHost.h, "viewer-1", "agent.operatorMessage", {
            target: peerRef(agyAgent),
            text: "Should also be blocked",
          }),
        (err: Error & { code?: string }) => {
          assert.equal(err.code, "conflict");
          assert.equal(err.message, OPERATOR_TARGET_GUARD_MESSAGES.blocked);
          return true;
        },
      );
      assert.equal(agyHost.writes.length, 0);

      // 3. agent.peerMessage (reply) MUST NOT inject into blocked Antigravity terminal
      // Register an outgoing peer request via `peerInbox.start` as if Antigravity asked earlier before blocking
      const reqId = agyHost.h["peerInbox"].start(peerRef(agyAgent), peerRef(peerAgent));
      const replyRes = await invokeRpc(agyHost.h, peerHost.h.deviceId, "agent.peerMessage", {
        id: reqId,
        from: peerRef(peerAgent),
        to: peerRef(agyAgent),
        text: "Reply while genuinely blocked",
        reply: true,
      });
      assert.equal(replyRes.ok, true);
      assert.equal(replyRes.delivery, "reply_received");
      assert.equal(agyHost.writes.length, 0, "Blocked terminal must never receive reply keystrokes");
    } finally {
      agyHost.h.stop();
      peerHost.h.stop();
    }
  });

  test("rejects foreground PID change with explicit 'foreground agent changed' error across peerMessage & operatorMessage", async () => {
    const agyHost = makeHostFixture({
      deviceId: "dev-agy-pid",
      address: "pane-agy",
      name: "agy-pid",
      harness: "antigravity",
      pid: 6101,
      rawBlocked: true,
      screenText: AGY_REVIEWING_IDLE_SCREEN,
    });
    const peerHost = makeHostFixture({
      deviceId: "dev-peer-pid",
      address: "pane-peer",
      name: "codex-pid",
      harness: "codex",
      pid: 6202,
      rawBlocked: false,
    });

    try {
      const agyAgent = await agyHost.collectAndCalibrate();
      const peerAgent = await peerHost.collectAndCalibrate();
      assert.notEqual(agyAgent.status, "blocked");

      agyHost.h.remoteAgents.set(peerHost.h.deviceId, [peerAgent]);
      peerHost.h.remoteAgents.set(agyHost.h.deviceId, [agyAgent]);
      wirePeerCalls(agyHost.h, peerHost.h);
      wirePeerCalls(peerHost.h, agyHost.h);

      // Mutate live terminal foreground PID while cached agent still points to 6101
      agyHost.terminal.foreground = { pid: 9999, name: "antigravity" };

      assert.throws(
        () => assertHcTargetAcceptsInput(agyAgent, agyHost.terminal),
        { message: HC_TARGET_FOREGROUND_CHANGED_MESSAGE },
      );

      await assert.rejects(
        () =>
          peerHost.h.peerControl({
            action: "tell",
            hint: { terminal: "pane-peer" },
            target: agyAgent.key,
            text: "Wrong PID target",
          }),
        new RegExp(HC_TARGET_FOREGROUND_CHANGED_MESSAGE),
      );

      await assert.rejects(
        () =>
          invokeRpc(agyHost.h, "viewer-1", "agent.operatorMessage", {
            target: peerRef(agyAgent),
            text: "Wrong PID operator input",
          }),
        (err: Error & { code?: string }) => {
          assert.equal(err.code, "conflict");
          assert.equal(err.message, OPERATOR_TARGET_GUARD_MESSAGES.foreground_changed);
          return true;
        },
      );
      assert.equal(agyHost.writes.length, 0);
    } finally {
      agyHost.h.stop();
      peerHost.h.stop();
    }
  });

  test("sendAwoken trusts calibrated Antigravity ctx · reviewing (succeeds) and rejects genuine approval prompt", async () => {
    const agyHost = makeHostFixture({
      deviceId: "dev-agy-wake",
      address: "pane-agy",
      name: "agy-wake",
      harness: "antigravity",
      pid: 7101,
      rawBlocked: true,
      screenText: AGY_REVIEWING_IDLE_SCREEN,
    });
    agyHost.h.hc.list = async () => {};
    agyHost.h.hc.send = async (_id, text, _enter, sendOpts) => {
      sendOpts?.checkTarget?.();
      await sendOpts?.verifyForeground?.();
      agyHost.writes.push(text);
    };

    try {
      // Case 1: Antigravity ctx · reviewing + idle '>' -> calibrated non-blocked while raw hc is blocked -> sendAwoken MUST succeed
      const agyIdle = await agyHost.collectAndCalibrate();
      assert.notEqual(agyIdle.status, "blocked");
      assert.equal(HcAdapter.status(agyHost.terminal), "blocked");

      await agyHost.h["sendAwoken"](
        { agent: agyIdle, terminal: agyHost.terminal },
        "Resume after wake.",
        true,
      );
      assert.equal(agyHost.writes.length, 1);
      assert.equal(agyHost.writes[0], "Resume after wake.");

      // Case 2: Genuine approval prompt -> calibrated status stays blocked -> sendAwoken MUST reject with conflict
      agyHost.setScreen(AGY_REAL_APPROVAL_SCREEN);
      const agyBlocked = await agyHost.collectAndCalibrate();
      assert.equal(agyBlocked.status, "blocked");

      await assert.rejects(
        () =>
          agyHost.h["sendAwoken"](
            { agent: agyBlocked, terminal: agyHost.terminal },
            "Must not paste into approval dialog.",
            true,
          ),
        (err: Error & { code?: string }) => {
          assert.equal(err.code, "conflict");
          return true;
        },
      );
      assert.equal(agyHost.writes.length, 1, "sendAwoken must never inject keystrokes into a genuinely blocked terminal");
    } finally {
      agyHost.h.stop();
    }
  });
});
