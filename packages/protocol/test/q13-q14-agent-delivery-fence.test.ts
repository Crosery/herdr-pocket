import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  buildHostScopedQueueId,
  buildQueueAckKey,
  captureAgentDeliveryTarget,
  checkAgentDeliveryTarget,
  extractHostIdFromAgentKey,
  isSameHostWorkspaceTarget,
  matchesQueueEventAck,
} from "../src/index.ts";

describe("Q13/Q14 protocol agent delivery target & ACK fences", () => {
  test("captureAgentDeliveryTarget & checkAgentDeliveryTarget block exited shell, session change, PID change, harness change, device mismatch, and offline", () => {
    const target = captureAgentDeliveryTarget({
      deviceId: "host-a",
      sessionKey: "sess-1",
      programPid: 101,
      harness: "claude",
      isShell: false,
      exitedToShell: false,
    });
    assert.equal(target.requireAgent, true);
    assert.equal(target.sessionKey, "sess-1");
    assert.equal(target.programPid, 101);

    assert.deepEqual(
      checkAgentDeliveryTarget(target, {
        deviceId: "host-a",
        sessionKey: "sess-1",
        programPid: 101,
        harness: "claude",
        isShell: false,
        exitedToShell: false,
        online: true,
      }),
      { ok: true },
    );

    const exited = checkAgentDeliveryTarget(target, {
      deviceId: "host-a",
      sessionKey: undefined,
      programPid: 999,
      harness: "claude",
      isShell: false,
      exitedToShell: true,
      online: true,
    });
    assert.equal(exited.ok, false);
    if (!exited.ok) assert.equal(exited.code, "exited_to_shell");

    const rotated = checkAgentDeliveryTarget(target, {
      deviceId: "host-a",
      sessionKey: "sess-2",
      programPid: 202,
      harness: "claude",
      isShell: false,
      exitedToShell: false,
      online: true,
    });
    assert.equal(rotated.ok, false);
    if (!rotated.ok) assert.equal(rotated.code, "session_changed");

    const pidDrift = checkAgentDeliveryTarget(target, {
      deviceId: "host-a",
      sessionKey: "sess-1",
      programPid: 202,
      harness: "claude",
      isShell: false,
      exitedToShell: false,
      online: true,
    });
    assert.equal(pidDrift.ok, false);
    if (!pidDrift.ok) assert.equal(pidDrift.code, "pid_changed");

    const devDrift = checkAgentDeliveryTarget(target, {
      deviceId: "host-b",
      sessionKey: "sess-1",
      programPid: 101,
      harness: "claude",
      online: true,
    });
    assert.equal(devDrift.ok, false);
    if (!devDrift.ok) assert.equal(devDrift.code, "device_mismatch");

    const offline = checkAgentDeliveryTarget(target, {
      deviceId: "host-a",
      sessionKey: "sess-1",
      programPid: 101,
      harness: "claude",
      online: false,
    });
    assert.equal(offline.ok, false);
    if (!offline.ok) assert.equal(offline.code, "offline");

    const missing = checkAgentDeliveryTarget(target, null);
    assert.equal(missing.ok, false);
    if (!missing.ok) assert.equal(missing.code, "missing");

    // Transient reconnect snapshot missing sessionKey & programPid returns identity_pending (wait, never match or permanently fail)
    const pending = checkAgentDeliveryTarget(target, {
      deviceId: "host-a",
      sessionKey: undefined,
      programPid: undefined,
      harness: "claude",
      isShell: false,
      exitedToShell: false,
      online: true,
    });
    assert.equal(pending.ok, false);
    if (!pending.ok) assert.equal(pending.code, "identity_pending");
  });

  test("buildHostScopedQueueId prevents cross-host collisions at identical millisecond & sequence", () => {
    const fixedNow = 1767000000000;
    const idA = buildHostScopedQueueId("host-a", 1, fixedNow, "abc123");
    const idB = buildHostScopedQueueId("host-b", 1, fixedNow, "abc123");
    assert.notEqual(idA, idB);
    assert.ok(idA.includes("host-a"));
    assert.ok(idB.includes("host-b"));
  });

  test("buildQueueAckKey & matchesQueueEventAck validate device + agent + session + queueId", () => {
    const kA = buildQueueAckKey("host-a/hc:1", "q-shared", "host-a");
    const kB = buildQueueAckKey("host-b/hc:1", "q-shared", "host-b");
    assert.notEqual(kA, kB);

    assert.equal(
      matchesQueueEventAck(
        { queueId: "q1", deviceId: "host-a", agentKey: "host-a/hc:1", sessionKey: "sess-1" },
        { queueId: "q1", deviceId: "host-a", agentKey: "host-a/hc:1", sessionKey: "sess-1" },
      ),
      true,
    );
    assert.equal(
      matchesQueueEventAck(
        { queueId: "q1", deviceId: "host-b", agentKey: "host-b/hc:1", sessionKey: "sess-2" },
        { queueId: "q1", deviceId: "host-a", agentKey: "host-a/hc:1", sessionKey: "sess-1" },
      ),
      false,
    );
    assert.equal(
      matchesQueueEventAck(
        { queueId: "q1", deviceId: "host-a", agentKey: "host-a/hc:1", sessionKey: "sess-2" },
        { queueId: "q1", deviceId: "host-a", agentKey: "host-a/hc:1", sessionKey: "sess-1" },
      ),
      false,
    );
    // Legacy host omitting deviceId/sessionKey remains compatible on matching queueId.
    assert.equal(
      matchesQueueEventAck(
        { queueId: "q1", deviceId: "host-a", agentKey: "host-a/hc:1", sessionKey: "sess-1" },
        { queueId: "q1" },
      ),
      true,
    );
  });

  test("workspace target helpers enforce same-host boundaries", () => {
    assert.equal(extractHostIdFromAgentKey("host-a/hc:1"), "host-a");
    assert.equal(extractHostIdFromAgentKey("bare"), null);
    assert.equal(isSameHostWorkspaceTarget("host-a", "host-a"), true);
    assert.equal(isSameHostWorkspaceTarget("host-a", "host-b"), false);
  });
});
