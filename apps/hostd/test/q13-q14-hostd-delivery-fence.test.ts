import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import type { Agent } from "@herdr-pocket/protocol";
import { Host } from "../src/host.ts";

const tempDirs: string[] = [];
const prevEnv: Record<string, string | undefined> = {};

function withIsolatedHostEnv(): string {
  const dir = mkdtempSync(join(tmpdir(), "hp-q13-hostd-"));
  tempDirs.push(dir);
  for (const k of ["HOME", "HERDR_POCKET_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME"]) {
    if (!(k in prevEnv)) prevEnv[k] = process.env[k];
    process.env[k] = dir;
  }
  return dir;
}

afterEach(() => {
  for (const [k, v] of Object.entries(prevEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function createSyntheticHost(deviceId: string, initialAgents: Agent[]) {
  withIsolatedHostEnv();
  const host = new Host({
    config: {
      server: "https://pocket.example.com",
      deviceId,
      name: deviceId,
      token: "synthetic-token",
    },
    log: () => {},
  });
  const hcCalls: Array<{ op: string; localId: string; text?: string }> = [];
  const emittedQueueEvents: Array<{ agent: string; event: Record<string, unknown> }> = [];
  const h = host as unknown as Record<string, unknown>;
  h.hc = {
    terminals: new Map(),
    sendShell: async (localId: string, text: string) => {
      hcCalls.push({ op: "sendShell", localId, text });
    },
    send: async (localId: string, text: string) => {
      hcCalls.push({ op: "send", localId, text });
    },
    interrupt: async (localId: string) => {
      hcCalls.push({ op: "interrupt", localId });
      return { ok: true, mode: "ctrl_c" };
    },
    snapshotText: async () => "",
    keys: async () => {},
    dismissSubscreens: async () => {},
    read: async () => ({ text: "" }),
  };
  h.uniflo = { getSessionCausalWatermark: () => null };
  h.publishNow = () => {};
  h.publish = () => {};
  const origQueueEvent = (h.queueEvent as (agent: string, ev: unknown) => void).bind(host);
  h.sendStream = (_id: string, ev: unknown) => {
    emittedQueueEvents.push({ agent: String((ev as { agentKey?: string }).agentKey ?? ""), event: ev as Record<string, unknown> });
  };
  (h.streamMeta as Map<string, unknown>).set("s1", { kind: "terminal", agent: initialAgents[0]?.key });
  h.queueEvent = (agent: string, ev: unknown) => origQueueEvent(agent, ev);

  const setAgents = (list: Agent[]) => {
    h.agents = list;
    h.selfByKey = new Map(list.map((a) => [a.key, a]));
  };
  setAgents(initialAgents);
  const handlers = h.handlers as Record<string, (p: Record<string, unknown>, from: string) => Promise<Record<string, unknown>>>;
  return {
    host,
    call: (method: string, params: Record<string, unknown>, from = "viewer") => {
      const fn = handlers[method];
      assert.ok(fn, `missing handler ${method}`);
      return fn(params, from);
    },
    hcCalls,
    emittedQueueEvents,
    setAgents,
  };
}

describe("Q13/Q14 hostd queueId isolation and RPC instance fences", () => {
  test("two independent hosts at identical millisecond & queueSeq produce distinct host-scoped queueIds with deviceId+sessionKey ACKs", async () => {
    const fixedNow = 1767000000000;
    const origNow = Date.now;
    Date.now = () => fixedNow;
    try {
      const a1 = { key: "host-a/hc:1", deviceId: "host-a", localId: "hc:1", source: "hc", harness: "claude", cwd: "/workspace/demo", status: "working", sessionKey: "sess-a1", programPid: 101 } as Agent;
      const b1 = { key: "host-b/hc:1", deviceId: "host-b", localId: "hc:1", source: "hc", harness: "claude", cwd: "/workspace/demo", status: "working", sessionKey: "sess-b1", programPid: 201 } as Agent;
      const hostA = createSyntheticHost("host-a", [a1]);
      const hostB = createSyntheticHost("host-b", [b1]);
      const resA = await hostA.call("terminal.send", { agent: a1.key, text: "仅供演示，请概括标题。", enter: true, expectedSessionKey: "sess-a1", expectedProgramPid: 101, requireAgent: true });
      const resB = await hostB.call("terminal.send", { agent: b1.key, text: "仅供演示，请概括标题。", enter: true, expectedSessionKey: "sess-b1", expectedProgramPid: 201, requireAgent: true });
      assert.notEqual(resA.queueId, resB.queueId);
      assert.equal(resA.deviceId, "host-a");
      assert.equal(resB.deviceId, "host-b");
      assert.ok(hostA.emittedQueueEvents.some((e) => e.event.deviceId === "host-a" && e.event.sessionKey === "sess-a1" && e.event.queueId === resA.queueId));
      assert.ok(hostB.emittedQueueEvents.some((e) => e.event.deviceId === "host-b" && e.event.sessionKey === "sess-b1" && e.event.queueId === resB.queueId));
    } finally {
      Date.now = origNow;
    }
  });

  test("terminal.send rejects rotated sessionKey/programPid and exited-to-shell with conflict before touching PTY", async () => {
    const rotated = { key: "host-a/hc:1", deviceId: "host-a", localId: "hc:1", source: "hc", harness: "claude", cwd: "/workspace/demo", status: "idle", sessionKey: "sess-new-2", programPid: 202 } as Agent;
    const h = createSyntheticHost("host-a", [rotated]);

    await assert.rejects(
      () => h.call("terminal.send", { agent: rotated.key, text: "仅供演示，请概括标题。", enter: true, expectedSessionKey: "sess-old-1", expectedProgramPid: 101, requireAgent: true }),
      (err: { code?: string }) => err?.code === "conflict",
    );
    assert.equal(h.hcCalls.length, 0);

    // Matching instance succeeds cleanly.
    const ok = await h.call("terminal.send", { agent: rotated.key, text: "仅供演示，请概括标题。", enter: true, expectedSessionKey: "sess-new-2", expectedProgramPid: 202, requireAgent: true });
    assert.equal(ok.ok, true);
    assert.equal(ok.deviceId, "host-a");
  });

  test("terminal.interrupt rejects stale expectedSessionKey/expectedProgramPid so late stop never interrupts new session", async () => {
    const rotated = { key: "host-a/hc:1", deviceId: "host-a", localId: "hc:1", source: "hc", harness: "claude", cwd: "/workspace/demo", status: "working", sessionKey: "sess-new-2", programPid: 202 } as Agent;
    const h = createSyntheticHost("host-a", [rotated]);

    await assert.rejects(
      () => h.call("terminal.interrupt", { agent: rotated.key, expectedSessionKey: "sess-old-1", expectedProgramPid: 101 }),
      (err: { code?: string }) => err?.code === "conflict",
    );
    assert.equal(h.hcCalls.length, 0);

    const ok = await h.call("terminal.interrupt", { agent: rotated.key, expectedSessionKey: "sess-new-2", expectedProgramPid: 202 });
    assert.equal(ok.ok, true);
    assert.equal(h.hcCalls.filter((c) => c.op === "interrupt").length, 1);
  });
});
