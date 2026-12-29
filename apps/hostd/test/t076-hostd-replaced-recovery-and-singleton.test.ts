/**
 * Permanent Deterministic Regression Suite (T-076 Hostd):
 * Root Cause 1 — `code 4000 (replaced)` Permanent Zombie Disconnect & Self-Race Prevention:
 * 1. `connect()` cleanly detaches & terminates any still-CONNECTING/OPEN previous Relay socket so
 *    `hostd` can never self-race into a `4000 (replaced)` close.
 * 2. Pure `inspectLocalBootstrapOwner`, `computeReplacedBackoffMs`, and `decideReplacedCloseAction`
 *    enforce the `15s -> 30s -> 60s` bounded jittered ladder and distinguish:
 *    - unconfigured `localBootstrapPath` -> strict stop (embedded/test contract)
 *    - another live local PID owns `hostd-direct.json` -> stop AND exit (`onReplaced`)
 *    - self PID / dead PID / missing file -> polite bounded recovery reconnect (never permanent zombie)
 * 3. Live `Host` + live `WebSocketServer`: recovers from transient `4000 (replaced)` when this
 *    process still owns `hostd-direct.json`, resets consecutive-replaced counter after stable welcome,
 *    aborts and triggers `onReplaced` when another live local PID takes over (immediately or mid-backoff),
 *    and `cli.ts` wires `onReplaced` without deleting a newer daemon's `CONTROL_SOCKET`.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, test } from "node:test";
import { WebSocketServer, type WebSocket } from "ws";
import { HOST_WS_CLOSE_REPLACED_CODE, PROTOCOL_VERSION } from "@herdr-pocket/protocol";
import { Host } from "../src/host.ts";
import {
  REPLACED_RECOVERY_DELAYS_MS,
  REPLACED_RECOVERY_JITTER_MIN,
  REPLACED_STABLE_RESET_MS,
  computeReplacedBackoffMs,
  decideReplacedCloseAction,
  detachPreviousRelaySocket,
  inspectLocalBootstrapOwner,
} from "../src/replacedRecovery.ts";

const HOSTD_ROOT = resolve(import.meta.dirname, "..");

function makeBootstrapFile(dir: string, pid: number, token = "a".repeat(64), port = 7421): string {
  const file = join(dir, "hostd-direct.json");
  writeFileSync(
    file,
    JSON.stringify({ hostId: "dev-host-t076", port, token, pid, updatedAt: Date.now() }),
    { mode: 0o600 },
  );
  return file;
}

describe("T-076 Hostd: 4000 (replaced) polite recovery, singleton handover & self-race prevention", () => {
  test("1. Pure decision & bounded polite backoff ladder (15s -> 30s -> 60s max with jitter)", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "hp-t076-boot-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    assert.deepEqual([...REPLACED_RECOVERY_DELAYS_MS], [15_000, 30_000, 60_000]);
    assert.equal(REPLACED_STABLE_RESET_MS, 30_000);

    for (let attempt = 0; attempt < 6; attempt += 1) {
      const expectedMax = REPLACED_RECOVERY_DELAYS_MS[Math.min(attempt, REPLACED_RECOVERY_DELAYS_MS.length - 1)]!;
      const expectedMin = Math.round(expectedMax * REPLACED_RECOVERY_JITTER_MIN);
      const lo = computeReplacedBackoffMs(attempt, () => 0);
      const hi = computeReplacedBackoffMs(attempt, () => 1);
      assert.equal(lo, expectedMin, `attempt ${attempt} min jitter must equal ${expectedMin}`);
      assert.equal(hi, expectedMax, `attempt ${attempt} max jitter must equal ${expectedMax}`);
      assert.ok(hi <= 60_000, "polite recovery delay must never exceed 60_000ms");
    }

    // Unconfigured bootstrapPath -> strict stop preserving embedded/test contract
    const unconfigured = decideReplacedCloseAction({
      closeReason: "replaced",
      bootstrapPath: null,
      consecutiveReplaced: 0,
    });
    assert.equal(unconfigured.action, "stop");
    assert.equal(unconfigured.owner.status, "unconfigured");
    assert.ok(unconfigured.logMessage.includes("4000") && unconfigured.logMessage.includes("stopping reconnect loop"));

    // Self PID owns bootstrap -> polite retry
    const selfFile = makeBootstrapFile(dir, process.pid);
    assert.deepEqual(inspectLocalBootstrapOwner(selfFile, process.pid), { status: "self", pid: process.pid });
    const retrySelf = decideReplacedCloseAction({
      closeReason: "replaced",
      bootstrapPath: selfFile,
      consecutiveReplaced: 0,
      selfPid: process.pid,
      rng: () => 1,
    });
    assert.equal(retrySelf.action, "retry");
    assert.equal(retrySelf.delayMs, 15_000);
    assert.equal(retrySelf.nextConsecutiveReplaced, 1);

    // Another DEAD PID owns bootstrap -> polite retry
    const otherPid = process.pid + 10_000;
    const deadFile = makeBootstrapFile(dir, otherPid);
    const retryDead = decideReplacedCloseAction({
      closeReason: "replaced",
      bootstrapPath: deadFile,
      consecutiveReplaced: 1,
      selfPid: process.pid,
      isPidAlive: () => false,
      rng: () => 1,
    });
    assert.equal(retryDead.action, "retry");
    assert.equal(retryDead.owner.status, "other_dead");
    assert.equal(retryDead.delayMs, 30_000);
    assert.equal(retryDead.nextConsecutiveReplaced, 2);

    // Another ALIVE PID owns bootstrap -> stop_and_exit (never zombie)
    const aliveDecision = decideReplacedCloseAction({
      closeReason: "replaced",
      bootstrapPath: deadFile,
      consecutiveReplaced: 0,
      selfPid: process.pid,
      isPidAlive: (pid) => pid === otherPid,
    });
    assert.equal(aliveDecision.action, "stop_and_exit");
    assert.equal(aliveDecision.owner.status, "other_alive");
    assert.equal(aliveDecision.owner.pid, otherPid);

    // detachPreviousRelaySocket terminates CONNECTING (0) & OPEN (1) only
    let terminated = 0;
    detachPreviousRelaySocket({ readyState: 0, terminate: () => { terminated += 1; } });
    detachPreviousRelaySocket({ readyState: 1, terminate: () => { terminated += 1; } });
    detachPreviousRelaySocket({ readyState: 2, terminate: () => { terminated += 1; } });
    detachPreviousRelaySocket({ readyState: 3, terminate: () => { terminated += 1; } });
    assert.equal(terminated, 2);
  });

  test("2. Live Host: transient 4000 (replaced) while still local bootstrap owner recovers politely and resets counter after stable welcome", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "hp-t076-recover-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const bootstrapPath = makeBootstrapFile(dir, process.pid);

    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    t.after(() => wss.close());
    await new Promise<void>((resolveListening) => wss.once("listening", resolveListening));
    const port = (wss.address() as { port: number }).port;

    let attempts = 0;
    let resolveRecovered!: () => void;
    const recovered = new Promise<void>((r) => { resolveRecovered = r; });

    wss.on("connection", (ws: WebSocket) => {
      attempts += 1;
      if (attempts <= 2) {
        // Simulate transient race / stale Relay socket closing us with 4000 twice.
        ws.close(HOST_WS_CLOSE_REPLACED_CODE, "replaced");
        return;
      }
      ws.send(
        JSON.stringify({
          type: "welcome",
          protocol: PROTOCOL_VERSION,
          device: { id: "dev-host-t076", kind: "host", name: "test-host-t076", online: true },
        }),
      );
      resolveRecovered();
    });

    const logs: string[] = [];
    let replacedCallbackCount = 0;
    const host = new Host({
      config: {
        server: `http://127.0.0.1:${port}`,
        token: "tok-t076-recover",
        deviceId: "dev-host-t076",
        name: "test-host-t076",
        direct: false,
        autoResume: false,
      },
      autoStartUniflo: false,
      directBootstrapPath: bootstrapPath,
      replacedRecoveryDelaysMs: [40, 80, 120],
      replacedStableResetMs: 60,
      onReplaced: () => { replacedCallbackCount += 1; },
      log: (m) => logs.push(m),
    });
    t.after(() => host.stop());

    await host.start();
    await Promise.race([
      recovered,
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error("timed out waiting for 4000 recovery")), 3_000)),
    ]);

    assert.equal(attempts, 3, "host must politely reconnect twice after transient 4000 closes and succeed on attempt 3");
    assert.equal(replacedCallbackCount, 0, "transient 4000 while still owning bootstrap must NOT trigger process exit");
    assert.ok(
      logs.some((l) => l.includes("still owns local bootstrap") && l.includes("scheduling polite recovery reconnect #1")),
      `expected polite recovery diagnostic log, got: ${JSON.stringify(logs)}`,
    );

    // Wait past replacedStableResetMs (60ms) so consecutiveReplaced resets to 0.
    await new Promise((r) => setTimeout(r, 120));
    const tracker = (host as unknown as { replacedRecovery: { attempts: number } }).replacedRecovery;
    assert.equal(tracker.attempts, 0, "consecutiveReplaced counter must reset to 0 after staying welcomed past stable window");
  });

  test("3. Live Host: competing LIVE local PID in hostd-direct.json triggers immediate stop + onReplaced (both immediately and mid-backoff)", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "hp-t076-competing-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const newerPid = process.pid + 20_000;
    const bootstrapPath = makeBootstrapFile(dir, newerPid);

    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    t.after(() => wss.close());
    await new Promise<void>((resolveListening) => wss.once("listening", resolveListening));
    const port = (wss.address() as { port: number }).port;

    let attemptsImmediate = 0;
    wss.on("connection", (ws: WebSocket) => {
      attemptsImmediate += 1;
      ws.close(HOST_WS_CLOSE_REPLACED_CODE, "replaced");
    });

    const replacedEvents: Array<{ reason: string; ownerPid?: number }> = [];
    const hostA = new Host({
      config: {
        server: `http://127.0.0.1:${port}`,
        token: "tok-t076-competing",
        deviceId: "dev-host-t076",
        name: "test-host-t076",
        direct: false,
        autoResume: false,
      },
      autoStartUniflo: false,
      directBootstrapPath: bootstrapPath,
      replacedRecoveryDelaysMs: [40, 80, 120],
      isPidAlive: (pid) => pid === newerPid,
      onReplaced: (info) => replacedEvents.push(info),
      log: () => {},
    });
    t.after(() => hostA.stop());

    await hostA.start();
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(attemptsImmediate, 1, "host replaced by live newer local PID must NOT reconnect");
    assert.equal(replacedEvents.length, 1);
    assert.equal(replacedEvents[0]!.ownerPid, newerPid);

    // Mid-backoff takeover: starts owning bootstrap, gets 4000 -> schedules polite retry,
    // then newer live PID writes bootstrap BEFORE the retry timer fires -> aborts reconnect & fires onReplaced!
    const bootstrapPathB = join(dir, "hostd-direct-b.json");
    writeFileSync(
      bootstrapPathB,
      JSON.stringify({ hostId: "dev-host-t076", port: 7421, token: "b".repeat(64), pid: process.pid, updatedAt: Date.now() }),
    );
    const attemptsBeforeB = attemptsImmediate;
    const midBackoffEvents: Array<{ reason: string; ownerPid?: number }> = [];
    const hostB = new Host({
      config: {
        server: `http://127.0.0.1:${port}`,
        token: "tok-t076-competing-b",
        deviceId: "dev-host-t076",
        name: "test-host-t076",
        direct: false,
        autoResume: false,
      },
      autoStartUniflo: false,
      directBootstrapPath: bootstrapPathB,
      replacedRecoveryDelaysMs: [120, 240, 480],
      isPidAlive: (pid) => pid === newerPid,
      onReplaced: (info) => midBackoffEvents.push(info),
      log: () => {},
    });
    t.after(() => hostB.stop());

    await hostB.start();
    await new Promise((r) => setTimeout(r, 35));
    // Newer local daemon takes over hostd-direct.json while hostB is waiting in backoff
    writeFileSync(
      bootstrapPathB,
      JSON.stringify({ hostId: "dev-host-t076", port: 7422, token: "c".repeat(64), pid: newerPid, updatedAt: Date.now() }),
    );
    await new Promise((r) => setTimeout(r, 220));
    assert.equal(attemptsImmediate - attemptsBeforeB, 1, "hostB must abort scheduled reconnect once newer live PID owns bootstrap");
    assert.equal(midBackoffEvents.length, 1);
    assert.equal(midBackoffEvents[0]!.ownerPid, newerPid);
  });

  test("4. connect() terminates an existing OPEN/CONNECTING socket before opening a new one, and cli.ts wires onReplaced safely", async (t) => {
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    t.after(() => wss.close());
    await new Promise<void>((resolveListening) => wss.once("listening", resolveListening));
    const port = (wss.address() as { port: number }).port;

    const sockets: WebSocket[] = [];
    let closedFirst = false;
    wss.on("connection", (ws: WebSocket) => {
      sockets.push(ws);
      if (sockets.length === 1) {
        ws.on("close", () => { closedFirst = true; });
      }
      ws.send(
        JSON.stringify({
          type: "welcome",
          protocol: PROTOCOL_VERSION,
          device: { id: "dev-host-t076-selfrace", kind: "host", name: "test-host-selfrace", online: true },
        }),
      );
    });

    const host = new Host({
      config: {
        server: `http://127.0.0.1:${port}`,
        token: "tok-t076-selfrace",
        deviceId: "dev-host-t076-selfrace",
        name: "test-host-selfrace",
        direct: false,
        autoResume: false,
      },
      autoStartUniflo: false,
      directBootstrapPath: null,
      log: () => {},
    });
    t.after(() => host.stop());

    await host.start();
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(sockets.length, 1);

    // Trigger an overlapping connect() call while the first socket is still OPEN.
    (host as unknown as { connect: () => void }).connect();
    await new Promise((r) => setTimeout(r, 120));

    assert.equal(sockets.length, 2, "second connect() must open a replacement socket");
    assert.equal(closedFirst, true, "connect() MUST cleanly terminate any prior OPEN/CONNECTING socket to prevent self-racing 4000");

    // Verify cli.ts runDaemon wires onReplaced and preserves CONTROL_SOCKET on replaced shutdown.
    const cliSrc = readFileSync(resolve(HOSTD_ROOT, "src/cli.ts"), "utf8");
    assert.match(cliSrc, /onReplaced:\s*\(\)\s*=>/, "cli.ts runDaemon must wire onReplaced to avoid keeping zombie daemon alive");
    assert.match(cliSrc, /!IS_WINDOWS\s*&&\s*!replaced/, "cli.ts shutdown must NOT delete CONTROL_SOCKET when exiting due to replacement");
  });
});
