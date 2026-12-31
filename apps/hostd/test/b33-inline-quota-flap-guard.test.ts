import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, test } from "node:test";
import { WebSocketServer } from "ws";
import { HcAdapter, type HcTerminal } from "../src/hc.ts";
import { Host } from "../src/host.ts";
import {
  InlineErrorNoteDedup,
  shouldPreserveInlineErrorOnRawSigDrift,
} from "../src/inlineQuotaGuard.ts";

describe("b33 inline quota error 3-minute flap & duplicate warning prevention", () => {
  test("shouldPreserveInlineErrorOnRawSigDrift keeps inline quota error sticky across status_ms ticks", () => {
    const prevSig = "hc:idle:1798720000000:42:::0";
    const driftedStatusMs = "hc:idle:1798720180000:42:::0";
    const driftedDoneSameTurn = "hc:done:1798720360000:42:::0";

    assert.equal(
      shouldPreserveInlineErrorOnRawSigDrift(prevSig, driftedStatusMs, { rawStatus: "idle", rawErrored: false }),
      true,
      "volatile status_ms tick on idle agent must not flap errored true -> false -> true",
    );
    assert.equal(
      shouldPreserveInlineErrorOnRawSigDrift(prevSig, driftedDoneSameTurn, { rawStatus: "done", rawErrored: false }),
      true,
      "same-turn done status_ms drift must keep error sticky until screen scan confirms recovery",
    );
  });

  test("shouldPreserveInlineErrorOnRawSigDrift immediately clears on genuine working, turn advance, or exit transitions", () => {
    const prevSig = "hc:idle:1798720000000:42:::0";
    assert.equal(
      shouldPreserveInlineErrorOnRawSigDrift(prevSig, "hc:working:1798720180000:42:::0", {
        rawStatus: "working",
        rawErrored: false,
      }),
      false,
      "starting a working turn must clear inline error immediately",
    );
    assert.equal(
      shouldPreserveInlineErrorOnRawSigDrift(prevSig, "hc:idle:1798720180000:43:::0", {
        rawStatus: "idle",
        rawErrored: false,
      }),
      false,
      "advancing turn counter must clear stale inline error immediately",
    );
    assert.equal(
      shouldPreserveInlineErrorOnRawSigDrift(prevSig, "hc:exited:1798720180000:42:::0", {
        rawStatus: "exited",
        rawErrored: false,
      }),
      false,
      "exited agent must clear inline error immediately",
    );
    assert.equal(
      shouldPreserveInlineErrorOnRawSigDrift("hc:blocked:1798720000000:42:::1", "hc:idle:1798720180000:42:::0", {
        rawStatus: "idle",
        rawErrored: false,
      }),
      false,
      "explicit raw hc errored 1 -> 0 transition must clear immediately",
    );
  });

  test("InlineErrorNoteDedup emits once per semantic (kind, statusNote) across 10+ rescans until genuinely cleared", () => {
    const dedup = new InlineErrorNoteDedup(4);
    const quotaErr = { kind: "quota" as const, statusNote: "Google AI Ultra 额度已耗尽 · 重置：9:26 PM" };

    assert.equal(dedup.shouldEmit("h1/hc:t602", quotaErr), true);
    for (let i = 0; i < 12; i += 1) {
      assert.equal(dedup.shouldEmit("h1/hc:t602", quotaErr), false, `poll ${i} must be suppressed`);
    }

    // Different reset time or different error note emits once cleanly
    const nextResetErr = { kind: "quota" as const, statusNote: "Google AI Ultra 额度已耗尽 · 重置：2:26 AM" };
    assert.equal(dedup.shouldEmit("h1/hc:t602", nextResetErr), true);
    assert.equal(dedup.shouldEmit("h1/hc:t602", nextResetErr), false);

    // After genuine clear (agent recovered), a subsequent occurrence emits once again
    dedup.clear("h1/hc:t602");
    assert.equal(dedup.shouldEmit("h1/hc:t602", nextResetErr), true);

    // Prune drops exited agents cleanly
    dedup.prune(new Set(["h1/hc:other"]));
    assert.equal(dedup.shouldEmit("h1/hc:t602", nextResetErr), true);
  });

  test("Host clears InlineErrorNoteDedup on clean screen scan even after external cache clear (terminal.send / auto-switch) so identical errors re-emit later", async () => {
    const wss = new WebSocketServer({ noServer: true });
    const server = createServer();
    server.on("upgrade", (req, socket, head) => wss.handleUpgrade(req, socket, head, () => {}));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));

    const notedEvents: Array<{ kind: string; msg: string }> = [];
    const h = new Host({
      config: {
        server: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        token: "t",
        deviceId: "d1",
        name: "test-host",
      },
      autoStartUniflo: false,
      log() {},
    });
    const origNote = (h as any).note.bind(h);
    (h as any).note = (level: string, kind: string, msg: string, data?: unknown) => {
      notedEvents.push({ kind, msg });
      return origNote(level, kind, msg, data);
    };

    try {
      h.sources = ["hc"];
      const term: HcTerminal = {
        address: "t602",
        state: "live",
        pid: 3001,
        turn: 7,
        status: { app: "antigravity", state: "idle" },
        status_ms: Date.now() - 10_000,
        foreground: { pid: 3002, argv: ["agy", "--conversation=demo"] },
      };
      h.hc.terminals.set("t602", term);
      const baseAgent = HcAdapter.toAgent(term, "d1");
      h.agents = [baseAgent];

      const genericRateLimitScreen = [
        "Error: HTTP 429 Too Many Requests - 5h quota exceeded",
        "────────────────────────────────────────────────",
        ">",
        "────────────────────────────────────────────────",
        "Gemini 4 Neon · 12% ctx · idle",
      ].join("\n");
      const cleanRecoveredScreen = [
        "All checks passed.",
        "────────────────────────────────────────────────",
        ">",
        "────────────────────────────────────────────────",
        "Gemini 4 Neon · 14% ctx · idle",
      ].join("\n");

      let currentScreen = genericRateLimitScreen;
      h.hc.snapshotWithMeta = async () => ({
        text: currentScreen,
        ansi: currentScreen,
        cols: 90,
        rows: 30,
        altScreen: false,
      });

      // 1. Initial quota error -> emits exactly 1 `hc.inline_quota_error` warning
      await (h as any).refreshScreenQueues();
      assert.equal(notedEvents.filter((e) => e.kind === "hc.inline_quota_error").length, 1);

      // 2. External cache delete (simulating `terminal.send` / `observeLiveSessionEvent` before screen recovery)
      (h as any).inlineQuotaErrorByAgent.delete(baseAgent.key);

      // 3. Clean screen scan confirms `!inlineErr` -> MUST clear `inlineErrorNotedByAgent` even though map was already deleted
      currentScreen = cleanRecoveredScreen;
      term.status_ms = Date.now() - 2_000;
      h.agents = h.collect();
      await (h as any).refreshScreenQueues();

      // 4. Same generic error message occurs again later -> MUST re-emit `hc.inline_quota_error` (never stuck muted!)
      currentScreen = genericRateLimitScreen;
      term.turn = 8;
      term.status_ms = Date.now();
      h.agents = h.collect();
      await (h as any).refreshScreenQueues();
      assert.equal(
        notedEvents.filter((e) => e.kind === "hc.inline_quota_error").length,
        2,
        "identical generic quota error after external clear + clean recovery scan must re-emit",
      );
    } finally {
      h.stop();
      wss.close();
      server.closeAllConnections?.();
      server.close();
    }
  });
});
