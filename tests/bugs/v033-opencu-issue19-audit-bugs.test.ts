/**
 * Permanent cross-package regression suite for v0.3.3 — GitHub Issue #19 OpenCU v0.9.2 audit fixes.
 *
 * Paired ledger: `tests/bugs/v033-opencu-issue19-audit-bugs.md`
 *
 * Run standalone from repository root:
 *   node --test tests/bugs/v033-opencu-issue19-audit-bugs.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { Relay } from "../../apps/relay/src/server.ts";
import { OPENCU_PINNED_SHA256 } from "../../apps/hostd/src/computerUseRuntime.ts";
import {
  DEFAULT_CU_CLOSE_TIMEOUT_MS,
  detectErrorCodeFromContent,
  extractDisplayIdFromToolContent,
} from "../../apps/hostd/src/computerUseEngine.ts";
import { canSafelyFallbackFromBridge } from "../../apps/hostd/src/computerUsePlugin.ts";
import { isInteractiveHumanInstallAllowed, sanitizeComputerUseArgsForTarget } from "../../apps/hostd/src/computerUseCli.ts";

function readRepo(relPath: string): string {
  return readFileSync(fileURLToPath(new URL(`../../${relPath}`, import.meta.url)), "utf8");
}

async function connectWs(url: string): Promise<{
  ws: WebSocket;
  nextFrame: (pred: (m: Record<string, unknown>) => boolean, timeoutMs?: number) => Promise<Record<string, unknown>>;
}> {
  const ws = new WebSocket(url);
  const queue: Array<Record<string, unknown>> = [];
  const waiters: Array<{ pred: (m: Record<string, unknown>) => boolean; resolve: (m: Record<string, unknown>) => void }> = [];

  ws.on("message", (raw) => {
    const msg = JSON.parse(String(raw)) as Record<string, unknown>;
    const idx = waiters.findIndex((w) => w.pred(msg));
    if (idx >= 0) {
      const [w] = waiters.splice(idx, 1);
      w!.resolve(msg);
    } else {
      queue.push(msg);
    }
  });

  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });

  const nextFrame = (pred: (m: Record<string, unknown>) => boolean, timeoutMs = 4000) => {
    const existing = queue.findIndex(pred);
    if (existing >= 0) {
      return Promise.resolve(queue.splice(existing, 1)[0]!);
    }
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for WS frame; queued=${JSON.stringify(queue)}`)), timeoutMs);
      waiters.push({
        pred,
        resolve: (m) => {
          clearTimeout(timer);
          resolve(m);
        },
      });
    });
  };

  return { ws, nextFrame };
}

describe("B-330-I19-01: Relay routeRpc enforces fail-closed viewer-only gate on human-privileged cu.* RPCs", () => {
  test("non-viewer (host) caller is rejected with forbidden for cu.install/takeover/resume/stop while viewer is forwarded", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "relay-i19-"));
    const ADMIN = "relay-i19-admin-token-0123456789";
    const relay = new Relay({ dbPath: join(tmp, "relay.sqlite"), adminToken: ADMIN, rpcTimeoutMs: 2000, log: () => {} });
    const port = await relay.listen(0, "127.0.0.1");
    const baseUrl = `http://127.0.0.1:${port}`;

    const registerDevice = async (name: string, kind: "host" | "viewer") => {
      const codeRes = await fetch(`${baseUrl}/v1/pair/codes`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${ADMIN}` },
        body: JSON.stringify({ kind }),
      });
      assert.equal(codeRes.status, 200);
      const { code } = (await codeRes.json()) as { code: string };
      const res = await fetch(`${baseUrl}/v1/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code, name, kind }),
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { token: string; device: { id: string } };
      return { deviceId: body.device.id, token: body.token };
    };

    const hostA = await registerDevice("host-a", "host");
    const hostB = await registerDevice("host-b", "host");
    const viewer = await registerDevice("phone-1", "viewer");

    const connHostA = await connectWs(`ws://127.0.0.1:${port}/v1/ws?token=${encodeURIComponent(hostA.token)}`);
    const connHostB = await connectWs(`ws://127.0.0.1:${port}/v1/ws?token=${encodeURIComponent(hostB.token)}`);
    const connViewer = await connectWs(`ws://127.0.0.1:${port}/v1/ws?token=${encodeURIComponent(viewer.token)}`);

    try {
      for (const [c, dev] of [
        [connHostA, hostA],
        [connHostB, hostB],
        [connViewer, viewer],
      ] as const) {
        c.ws.send(JSON.stringify({ type: "hello", deviceId: dev.deviceId, version: 1 }));
        const hi = await c.nextFrame((m) => m.type === "welcome");
        assert.equal(hi.type, "welcome");
      }

      // Host B MUST be rejected fail-closed with `forbidden` for every user-only CU RPC to Host A
      for (const method of ["cu.install", "cu.takeover", "cu.resume", "cu.stop"] as const) {
        const id = `host-deny-${method}`;
        connHostB.ws.send(
          JSON.stringify({ type: "rpc", id, to: hostA.deviceId, method, params: { sessionId: "s1", actor: "user" } }),
        );
        const reply = await connHostB.nextFrame((m) => m.type === "rpc_result" && m.id === id);
        assert.equal((reply.error as { code?: string })?.code, "forbidden", `host calling ${method} MUST be forbidden`);
      }

      // Viewer calling `cu.stop` to Host A MUST be forwarded cleanly
      const viewerReqId = "viewer-ok-stop";
      connViewer.ws.send(
        JSON.stringify({
          type: "rpc",
          id: viewerReqId,
          to: hostA.deviceId,
          method: "cu.stop",
          params: { all: true, actor: "user" },
        }),
      );
      const forwarded = await connHostA.nextFrame((m) => m.type === "rpc" && m.method === "cu.stop");
      assert.equal(forwarded.from, viewer.deviceId);
      connHostA.ws.send(
        JSON.stringify({
          type: "rpc_result",
          id: forwarded.id,
          result: { ok: true, stoppedSessions: [], ownership: "stoppedByPerson" },
        }),
      );
      const viewerRes = await connViewer.nextFrame((m) => m.type === "rpc_result" && m.id === viewerReqId);
      assert.equal((viewerRes.result as { ok?: boolean })?.ok, true);
    } finally {
      connHostA.ws.close();
      connHostB.ws.close();
      connViewer.ws.close();
      await relay.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("B-330-I19-02: Cross-package Issue #19 P0/P1/P2 backend security & protocol invariants", () => {
  test("verifies pinned SHA-256, zero-replay bridge, safe error parsing, 35s close window, and CLI guards", () => {
    // P1-6 pinned SHA-256 hashes for v0.9.2
    assert.equal(OPENCU_PINNED_SHA256["0.9.2"]?.["darwin-arm64"], "32b1409eaed6ae9db64a504fef2ea86f8bc5eb99310e7c6d524bfcce52acb001");
    assert.equal(OPENCU_PINNED_SHA256["0.9.2"]?.["win32-x64"], "ade59a41e317769432971d5ad36375a3accb172897dbf63221b38e6b780ab0f4");
    assert.equal(OPENCU_PINNED_SHA256["0.9.2"]?.["linux-x64"], "3e34d527a889418c96eb2abb7c1167934f115fb316703651b4e04e600519b74b");
    assert.equal(OPENCU_PINNED_SHA256["0.9.2"]?.["android-jar"], "0c41818d70b0157fe1c0cfd69f52fc13515234c377a818f47d679f82c766b272");

    // P0-2 normal text never false-latches
    assert.deepEqual(detectErrorCodeFromContent(undefined, [{ type: "text", text: "STOPPED_BY_PERSON" }], false), {});

    // P0-3 bridge timeout never falls back
    assert.equal(
      canSafelyFallbackFromBridge(Object.assign(new Error("timeout"), { name: "TimeoutError" }), { port: 1, token: "t", pid: 999999 }, () => false).allowFallback,
      false,
    );

    // P1-2 JSON displayID parsing
    assert.equal(extractDisplayIdFromToolContent([{ type: "text", text: '{"displayID":42}' }]), "42");
    assert.equal(extractDisplayIdFromToolContent([{ type: "text", text: '{"started":true,"displayId":2}' }]), "2");

    // P1-7 35s close window + non-TTY CLI install blocked
    assert.equal(DEFAULT_CU_CLOSE_TIMEOUT_MS, 35_000);
    assert.equal(isInteractiveHumanInstallAllowed({ HERDR_TERMINAL: "t1" }, true, true).allowed, false);

    // P2-4 Android schema sanitization
    assert.deepEqual(
      sanitizeComputerUseArgsForTarget("click", { app: "X", scope: 1, mouse_button: "right", disableDiff: true }, "android:SER1"),
      { app: "X" },
    );

    // Source-level regression guards
    const runtimeSrc = readRepo("apps/hostd/src/computerUseRuntime.ts");
    assert.doesNotMatch(runtimeSrc, /accessibility\.\*false\|screen\.\*false/, "buggy greedy macOS doctor regex must stay removed");
    assert.match(runtimeSrc, /\.build", "win", "agent-desktop", "OpenCU\.AgentDesktop\.exe"/);
    assert.match(runtimeSrc, /AT_SPI_BUS_ADDRESS/);
    assert.doesNotMatch(runtimeSrc, /env\.AT_SPI_BUS\b/);

    const relaySrc = readRepo("apps/relay/src/server.ts");
    assert.match(relaySrc, /VIEWER_ONLY_RPC\.has\(frame\.method\)\s*&&\s*caller\?\.device\?\.kind\s*!==\s*"viewer"/);
  });
});
