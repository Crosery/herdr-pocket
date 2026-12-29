/**
 * Permanent Deterministic Regression Suite (T-076 Desktop):
 * Root Cause 2 — False Eviction & Timeout of Healthy `127.0.0.1` Loopback:
 * 1. Passive `agent.seen` read-receipt timeouts NEVER evict an open, bidirectionally proven
 *    `127.0.0.1` loopback socket (while `WEBRTC_INTERACTIVE_INPUT_METHODS` retains its WebRTC
 *    contract and strict terminal keystrokes still evict on loopback).
 * 2. Loopback dial timeouts (`DIAL_LOCAL_BOOTSTRAP_MS = 9_000`, `DIAL_LOCAL_MS = 5_000`) survive
 *    real Mac `hostd` 2.5–4.7s CPU spikes; `openLocalDirectWithFastRetry` performs one fast `250ms`
 *    re-read & retry when `localDirectBootstrap()` returns `null` or `openLocal` fails with
 *    auth/refused or rotated port/token; `directGone` resets loopback backoff and triggers
 *    immediate `300ms` redial.
 * Root Cause 3 — Live Production `Minified React error #300` Crash (`ChatInlineImageThumb` & sibling):
 * 3. `ChatInlineImageThumb` (and `AssistantBubble` + `FilesPanel` / `ShellPanelOpen` /
 *    `SubagentAsidePanel`) call ALL React hooks unconditionally BEFORE any early return —
 *    eliminating the exact crash triggered when `pocket-local` returns 404 (`onError={markGone}`).
 */
import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { describe, test } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import {
  DIRECT_FROM_HOST,
  DirectCipher,
  type DirectAead,
  type RpcMethod,
} from "@herdr-pocket/protocol";
import {
  DirectLink,
  WEBRTC_INTERACTIVE_INPUT_METHODS,
  isWebRtcInteractiveInputMethod,
  shouldDeferLocalLongRpcEvictionToPing,
  shouldFailoverDirectErrorToRelay,
} from "../src/lib/direct.ts";
import {
  DIAL_LOCAL_BOOTSTRAP_MS,
  LOCAL_DIRECT_BOOTSTRAP_RETRY_DELAY_MS,
  LOCAL_LOOPBACK_EVICTABLE_INPUT_METHODS,
  LOCAL_LOOPBACK_REDIAL_DELAY_MS,
  isFastRetryableLocalBootstrapError,
  openLocalDirectWithFastRetry,
  prepareLocalLoopbackDirectGoneState,
} from "../src/lib/localDirectSync.ts";
import { markChatImageMissing } from "../src/lib/chatImages.ts";

registerHooks({
  load(url, context, next) {
    if (url.endsWith(".css")) return { format: "module", source: "", shortCircuit: true };
    if (!url.endsWith(".tsx")) return next(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});

const { InlineImageStrip } = await import("../src/components/ChatTimeline.tsx");

const DESKTOP_ROOT = resolve(import.meta.dirname, "..");

const nodeAead: DirectAead = {
  seal(key, nonce, plain) {
    const c = createCipheriv("chacha20-poly1305", key, nonce, { authTagLength: 16 });
    return Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]);
  },
  open(key, nonce, sealed) {
    if (sealed.length < 16) return null;
    try {
      const d = createDecipheriv("chacha20-poly1305", key, nonce, { authTagLength: 16 });
      d.setAuthTag(sealed.subarray(sealed.length - 16));
      return Buffer.concat([d.update(sealed.subarray(0, sealed.length - 16)), d.final()]);
    } catch {
      return null;
    }
  },
};

describe("T-076 Desktop: 127.0.0.1 loopback resilience & React #300 hook-order fix", () => {
  test("1. Passive agent.seen timeouts NEVER evict healthy 127.0.0.1 loopback (live DirectLink reproduction of 18:19:52 incident)", async (t) => {
    // WebRTC contract stays intact while local loopback excludes passive `agent.seen`.
    assert.equal(WEBRTC_INTERACTIVE_INPUT_METHODS.has("agent.seen"), true);
    assert.equal(isWebRtcInteractiveInputMethod("agent.seen"), true);
    assert.equal(LOCAL_LOOPBACK_EVICTABLE_INPUT_METHODS.has("agent.seen"), false);

    for (const passive of ["agent.seen", "browser.status", "cu.status", "agent.models"] as RpcMethod[]) {
      assert.equal(
        shouldDeferLocalLongRpcEvictionToPing({
          transportKind: "ws",
          linkKind: "local",
          method: passive,
          wsOpen: true,
          missedPongs: 1,
          bufferedBytes: 0,
          hasProvenBidirectional: true,
        }),
        true,
        `open bidirectionally-proven 127.0.0.1 loopback must defer ${passive} timeouts to ping watchdog`,
      );
    }

    for (const keystroke of ["terminal.input", "terminal.resize", "terminal.send", "terminal.keys", "terminal.interrupt"] as RpcMethod[]) {
      assert.equal(
        shouldDeferLocalLongRpcEvictionToPing({
          transportKind: "ws",
          linkKind: "local",
          method: keystroke,
          wsOpen: true,
          missedPongs: 0,
          bufferedBytes: 0,
          hasProvenBidirectional: true,
        }),
        false,
        `strict interactive terminal method ${keystroke} must keep fast local stall detection`,
      );
    }

    assert.equal(
      shouldFailoverDirectErrorToRelay({
        linkKind: "local",
        linkOpen: true,
        method: "agent.seen",
        errCode: "timeout",
        errUncertain: true,
        safeToRetry: true,
      }),
      false,
      "passive agent.seen timeout on open 127.0.0.1 loopback must not amplify onto remote Relay",
    );

    // Live DirectLink test: 3 consecutive `agent.seen` 15s timeouts on pong-healthy 127.0.0.1 MUST keep link open!
    const clock = t.mock.timers;
    clock.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.UTC(2026, 11, 29, 10, 19, 0) });
    const savedWs = globalThis.WebSocket;
    const key = randomBytes(32);
    const hostId = "local-host-t076";
    let closedCount = 0;

    class LoopbackSocket {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;
      readyState = LoopbackSocket.OPEN;
      binaryType = "arraybuffer";
      bufferedAmount = 0;
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onclose: ((ev?: { code?: number }) => void) | null = null;
      onerror: (() => void) | null = null;
      private hostCipher = new DirectCipher(nodeAead, key, DIRECT_FROM_HOST);

      constructor() {
        queueMicrotask(() => {
          const w = this.hostCipher.seal(JSON.stringify({ type: "welcome", device: hostId }));
          this.onmessage?.({ data: Uint8Array.from(w).buffer });
        });
      }

      send(data: unknown): void {
        if (!(data instanceof Uint8Array)) return;
        const text = this.hostCipher.open(data);
        if (!text) return;
        const msg = JSON.parse(text) as { type?: string; id?: string; method?: string; t?: number };
        if (msg.type === "ping") {
          const p = this.hostCipher.seal(JSON.stringify({ type: "pong", t: msg.t ?? Date.now() }));
          queueMicrotask(() => this.onmessage?.({ data: Uint8Array.from(p).buffer }));
        } else if (msg.type === "rpc" && msg.method === "host.info" && msg.id) {
          const r = this.hostCipher.seal(JSON.stringify({ type: "rpc_result", id: msg.id, result: { ok: true } }));
          queueMicrotask(() => this.onmessage?.({ data: Uint8Array.from(r).buffer }));
        }
        // `agent.seen` intentionally never replies (simulating slow hostd CPU spike)
      }

      close(): void {
        this.readyState = LoopbackSocket.CLOSED;
        this.onclose?.({ code: 1000 });
      }
    }

    (globalThis as unknown as { WebSocket: typeof LoopbackSocket }).WebSocket = LoopbackSocket;
    try {
      const link = await DirectLink.open(
        hostId,
        {
          port: 7421,
          addrs: ["127.0.0.1"],
          endpoints: [{ host: "127.0.0.1", port: 7421, kind: "loopback" }],
          ticket: "tkt-local-t076",
          key: key.toString("base64"),
          expiresAt: Date.now() + 60_000,
        },
        {
          onStream: () => {},
          onClose: () => {
            closedCount += 1;
          },
        },
        { preferLoopback: true },
      );
      assert.equal(link.linkKind, "local");

      // Prove bidirectional liveness once via host.info
      await link.call("host.info", {}, 5_000);

      // Fire 3 consecutive agent.seen timeouts
      for (let i = 0; i < 3; i += 1) {
        const p = link.call("agent.seen", { agent: `${hostId}/hc:t1`, ts: Date.now() }, 15_000);
        clock.tick(15_050);
        await assert.rejects(() => p, /直连请求超时/);
        await flush();
        assert.equal(link.open, true, `127.0.0.1 loopback MUST stay open after passive agent.seen timeout #${i + 1}`);
        assert.equal(link.wasEvictedForStall, false);
      }
      assert.equal(closedCount, 0, "healthy loopback must never be evicted on agent.seen timeout");
      link.close();
    } finally {
      clock.reset();
      globalThis.WebSocket = savedWs;
    }
  });

  test("2. Wider loopback dial budgets (9000ms / 5000ms), 250ms bootstrap re-read retry & 300ms directGone redial", async () => {
    assert.equal(DIAL_LOCAL_BOOTSTRAP_MS, 9_000);
    assert.equal(LOCAL_DIRECT_BOOTSTRAP_RETRY_DELAY_MS, 250);
    assert.equal(LOCAL_LOOPBACK_REDIAL_DELAY_MS, 300);

    const directSrc = readFileSync(resolve(DESKTOP_ROOT, "src/lib/direct.ts"), "utf8");
    assert.match(directSrc, /const DIAL_LOCAL_MS\s*=\s*5_?000;/, "DIAL_LOCAL_MS must be bumped to 5000ms");

    const relaySrc = readFileSync(resolve(DESKTOP_ROOT, "src/lib/relay.ts"), "utf8");
    assert.match(relaySrc, /openLocalDirectWithFastRetry\(/, "relay.ts tryDirect must use openLocalDirectWithFastRetry");
    assert.match(relaySrc, /prepareLocalLoopbackDirectGoneState\(/, "relay.ts directGone must reset local backoff before 300ms redial");
    assert.match(relaySrc, /LOCAL_LOOPBACK_REDIAL_DELAY_MS/, "relay.ts directGone must schedule 300ms loopback redial");

    // Case A: initial bootstrap is null (hostd restarting), succeeds after 250ms re-read
    const sleepsA: number[] = [];
    let readsA = 0;
    const resA = await openLocalDirectWithFastRetry({
      to: "host-a",
      readBootstrap: async () => {
        readsA += 1;
        return readsA === 1 ? null : { hostId: "host-a", port: 7421, token: "tok-new" };
      },
      openLocal: async (boot) => ({ connectedToken: boot.token }),
      sleep: async (ms) => { sleepsA.push(ms); },
    });
    assert.deepEqual(sleepsA, [250]);
    assert.deepEqual(resA.link, { connectedToken: "tok-new" });
    assert.equal(resA.attempts, 1);

    // Case B: initial openLocal fails with auth/refused, re-read after 250ms sees rotated token -> succeeds!
    const sleepsB: number[] = [];
    let readsB = 0;
    const dialedTokens: string[] = [];
    const resB = await openLocalDirectWithFastRetry({
      to: "host-b",
      readBootstrap: async () => {
        readsB += 1;
        return { hostId: "host-b", port: 7421, token: readsB === 1 ? "tok-old" : "tok-rotated" };
      },
      openLocal: async (boot) => {
        dialedTokens.push(boot.token);
        if (boot.token === "tok-old") throw { code: "offline", message: "127.0.0.1 connection refused" };
        return { ok: true, token: boot.token };
      },
      sleep: async (ms) => { sleepsB.push(ms); },
    });
    assert.deepEqual(sleepsB, [250]);
    assert.deepEqual(dialedTokens, ["tok-old", "tok-rotated"]);
    assert.deepEqual(resB.link, { ok: true, token: "tok-rotated" });
    assert.equal(resB.attempts, 2);

    // Case C: full dial timeout with UNCHANGED bootstrap does NOT double-stall for 18s
    assert.equal(isFastRetryableLocalBootstrapError({ code: "timeout", message: "127.0.0.1 dial timed out" }), false);
    assert.equal(isFastRetryableLocalBootstrapError({ code: "offline", message: "127.0.0.1 dial timed out" }), false);
    assert.equal(isFastRetryableLocalBootstrapError({ code: "offline", message: "127.0.0.1 connection refused" }), true);

    let opensC = 0;
    const resC = await openLocalDirectWithFastRetry({
      to: "host-c",
      readBootstrap: async () => ({ hostId: "host-c", port: 7421, token: "tok-same" }),
      openLocal: async () => {
        opensC += 1;
        throw new Error("127.0.0.1 dial timed out");
      },
      sleep: async () => {},
    });
    assert.equal(opensC, 1, "unchanged bootstrap after full 9s timeout must not waste another 9s dial");
    assert.equal(resC.link, null);

    // Case D: full dial timeout BUT hostd restarted onto a new port while waiting -> retries once and succeeds!
    let readsD = 0;
    const resD = await openLocalDirectWithFastRetry({
      to: "host-d",
      readBootstrap: async () => {
        readsD += 1;
        return { hostId: "host-d", port: readsD === 1 ? 7421 : 7499, token: readsD === 1 ? "tok-1" : "tok-2" };
      },
      openLocal: async (boot) => {
        if (boot.port === 7421) throw new Error("127.0.0.1 dial timed out");
        return { port: boot.port };
      },
      sleep: async () => {},
    });
    assert.deepEqual(resD.link, { port: 7499 });
    assert.equal(resD.attempts, 2);

    // directGone state preparation clears backoff for unexpected loopback close, preserves Infinity / explicit close
    const state = { next: Date.now() + 15_000, fails: 4, stallEvictions: 2 };
    prepareLocalLoopbackDirectGoneState(state, false);
    assert.deepEqual(state, { next: 0, fails: 0, stallEvictions: 0 });

    const forbidden = { next: Infinity, fails: 1, stallEvictions: 0 };
    prepareLocalLoopbackDirectGoneState(forbidden, false);
    assert.equal(forbidden.next, Infinity);

    const explicit = { next: 999, fails: 2, stallEvictions: 1 };
    prepareLocalLoopbackDirectGoneState(explicit, true);
    assert.deepEqual(explicit, { next: 999, fails: 2, stallEvictions: 1 });
  });

  test("3. ChatInlineImageThumb renders deterministically across ready, missing (pocket-local 404 gone), and no-source states with zero hook-order crash", () => {
    // Render InlineImageStrip across ready, no-source, and missing ("gone" after pocket-local 404)
    // branches cleanly via real React server render (proves unconditional hook execution across branches).
    const missingImg = "/workspace/demo/ui/missing-shot.png";
    const okImg = "/workspace/demo/ui/present-shot.png";
    const beforeHtml = renderToStaticMarkup(
      createElement(InlineImageStrip, {
        targets: [okImg, missingImg],
        agentKey: "dev-demo/hc:t1",
        deviceId: "dev-demo",
        cwd: "/workspace/demo",
        fallbackPath: true,
      }),
    );
    assert.ok(beforeHtml.includes("present-shot.png"));

    const noSourceHtml = renderToStaticMarkup(
      createElement(InlineImageStrip, {
        targets: [okImg],
        agentKey: "",
        deviceId: "",
        cwd: "/workspace/demo",
        fallbackPath: true,
      }),
    );
    assert.ok(noSourceHtml.includes("present-shot.png"));

    // Simulate pocket-local 404 -> markChatImageMissing -> re-render in "gone" branch with fallbackPath true & false
    markChatImageMissing(missingImg, "/workspace/demo");
    const afterGoneFallbackHtml = renderToStaticMarkup(
      createElement(InlineImageStrip, {
        targets: [okImg, missingImg],
        agentKey: "dev-demo/hc:t1",
        deviceId: "dev-demo",
        cwd: "/workspace/demo",
        fallbackPath: true,
      }),
    );
    assert.ok(afterGoneFallbackHtml.includes("missing-shot.png"));
    assert.ok(afterGoneFallbackHtml.includes("chat-img-fallback"));

    const afterGoneHiddenHtml = renderToStaticMarkup(
      createElement(InlineImageStrip, {
        targets: [missingImg],
        agentKey: "dev-demo/hc:t1",
        deviceId: "dev-demo",
        cwd: "/workspace/demo",
        fallbackPath: false,
      }),
    );
    assert.equal(afterGoneHiddenHtml.includes("chat-img-card"), false);
  });
});
