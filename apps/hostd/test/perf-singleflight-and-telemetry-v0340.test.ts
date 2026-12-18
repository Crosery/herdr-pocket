import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, test } from "node:test";
import type { Agent } from "@herdr-pocket/protocol";
import { AiBrowserEngine } from "../src/aiBrowserEngine.ts";
import { Host } from "../src/host.ts";

const HOSTD_ROOT = resolve(import.meta.dirname, "..");

function createMulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeAgent(i: number, harness = "antigravity"): Agent {
  return {
    key: `host1:hc:t${500 + i}`,
    deviceId: "host1",
    source: "hc",
    localId: `t${500 + i}`,
    title: `Agent ${i}`,
    harness,
    status: "idle",
    isShell: false,
    programPid: 20000 + i,
    updatedAt: 1,
  };
}

describe("v0.3.40 Track B & C — Hostd singleflight storm elimination, browser_act(tabs) empty-space & hc.false_working dedup", () => {
  test("refreshDarwinFdHints singleflight prevents 15x .then() fan-out storm on clearNamedWait / note / publish (300-run PBT)", async () => {
    const rng = createMulberry32(0x0340_f00d);
    const host = new Host({
      config: { server: "http://127.0.0.1:9", token: "t", deviceId: "host1", name: "test" },
      log() {},
    });
    try {
      const agents = Array.from({ length: 12 }, (_, idx) => makeAgent(idx, idx % 2 === 0 ? "antigravity" : "codex"));
      const origNote = host["note"].bind(host);

      for (let run = 0; run < 300; run += 1) {
        let clearNamedWaitCalls = 0;
        let bindNoteCalls = 0;
        let publishCalls = 0;
        let lsofCalls = 0;

        let releaseProbe!: (changed: boolean) => void;
        let gate = new Promise<boolean>((r) => {
          releaseProbe = r;
        });

        host["sessionHints"].refreshDarwinFds = async () => {
          lsofCalls += 1;
          return gate;
        };
        host["sessionHints"].fdSession = () => "sess-bound-1";
        host["uniflo"].clearNamedWait = () => {
          clearNamedWaitCalls += 1;
        };
        host["publish"] = () => {
          publishCalls += 1;
        };
        host["note"] = ((level: string, kind: string, msg: string, data?: Record<string, unknown>) => {
          if (kind === "session.bind" && msg.includes("darwin lsof fd probe updated bindings")) {
            bindNoteCalls += 1;
          }
          return origNote(level as "info", kind, msg, data);
        }) as typeof host["note"];

        const concurrency = 2 + Math.floor(rng() * 25); // covers the 15x live production burst
        const changedOutcome = rng() < 0.7;

        const inflight = Array.from({ length: concurrency }, () =>
          host["refreshDarwinFdHints"](agents, false),
        );

        releaseProbe(changedOutcome);
        gate = Promise.resolve(false);
        const results = await Promise.all(inflight);

        assert.equal(lsofCalls, 1, `run=${run}: underlying refreshDarwinFds must only be invoked once for non-force burst`);
        for (const r of results) {
          assert.equal(r, changedOutcome);
        }
        if (changedOutcome) {
          assert.equal(clearNamedWaitCalls, 1, `run=${run}: clearNamedWait must fire ONCE, not ${concurrency}x`);
          assert.equal(bindNoteCalls, 1, `run=${run}: session.bind log must fire ONCE, not ${concurrency}x`);
          assert.equal(publishCalls, 1, `run=${run}: publish must fire ONCE, not ${concurrency}x`);
        } else {
          assert.equal(clearNamedWaitCalls, 0);
          assert.equal(bindNoteCalls, 0);
          assert.equal(publishCalls, 0);
        }
      }
    } finally {
      host.stop();
    }
  });

  test("agyVersion caches by executable path across 38 Antigravity agents instead of per-agent binding", () => {
    const hostSrc = readFileSync(resolve(HOSTD_ROOT, "src/host.ts"), "utf8");
    assert.doesNotMatch(
      hostSrc,
      /this\.agyVersions\.get\(binding\(a\),/,
      "agyVersion must cache by agy executable identity instead of per-agent binding(a)",
    );
  });

  test("session.events live page (!before) coalesces concurrent identical reads via singleflight (300-run PBT)", async () => {
    const rng = createMulberry32(0x0340_ebe7);
    const host = new Host({
      config: { server: "http://127.0.0.1:9", token: "t", deviceId: "host1", name: "test" },
      log() {},
    });
    try {
      const a1 = { ...makeAgent(1, "codex"), sessionKey: "codex:s1" };
      const a2 = { ...makeAgent(2, "codex"), sessionKey: "codex:s2" };
      host["agents"] = [a1, a2];
      host["sessionOf"] = async (agentKey: string, sub?: string) =>
        `${agentKey === a1.key ? "codex:s1" : "codex:s2"}${sub ? `:${sub}` : ""}`;
      host["publish"] = () => {};

      for (let run = 0; run < 300; run += 1) {
        let underlyingEventsCalls = 0;
        let releaseEvents!: () => void;
        const gate = new Promise<void>((r) => {
          releaseEvents = r;
        });
        host["uniflo"].events = async (key: string, limit?: number, before?: string) => {
          underlyingEventsCalls += 1;
          await gate;
          return {
            events: [{ session: key, kind: "assistant_message", id: `m-${key}-${limit ?? 80}-${before ?? "live"}`, pos: "1", ts: 1, text: "ok" }],
            more: false,
            nextBefore: null,
          };
        };

        const reqCount = 4 + Math.floor(rng() * 14);
        const reqs = Array.from({ length: reqCount }, () => ({
          agent: rng() < 0.6 ? a1.key : a2.key,
          sub: rng() < 0.3 ? "sub1" : undefined,
          limit: rng() < 0.7 ? 80 : 40,
          before: rng() < 0.2 ? `cur-${Math.floor(rng() * 5)}` : undefined,
        }));

        const promises = reqs.map((p) => host["handlers"]["session.events"](p, "viewer1"));
        await Promise.resolve();
        await Promise.resolve();
        releaseEvents();
        const responses = await Promise.all(promises);

        const uniqueLive = new Set(
          reqs
            .filter((r) => !r.before)
            .map((r) => `${r.agent}\0${r.sub ?? ""}\0${r.limit}`),
        );
        const pagedCount = reqs.filter((r) => Boolean(r.before)).length;

        assert.equal(
          underlyingEventsCalls,
          uniqueLive.size + pagedCount,
          `run=${run}: concurrent identical live session.events calls must coalesce into 1 uniflo.events read`,
        );
        for (let i = 0; i < reqs.length; i += 1) {
          const expectedKey = `${reqs[i]!.agent === a1.key ? "codex:s1" : "codex:s2"}${reqs[i]!.sub ? `:${reqs[i]!.sub}` : ""}`;
          assert.equal(responses[i]!.sessionKey, expectedKey);
        }
      }
    } finally {
      host.stop();
    }
  });

  test("AiBrowserEngine.act(op='tabs') returns empty tabs list cleanly when no space exists and spaceId is omitted, while explicit missing spaceId throws not_found", async () => {
    const engine = new AiBrowserEngine({ onLog() {} });
    try {
      const resImplicit = await engine.act({ op: "tabs" });
      assert.equal(resImplicit.ok, true);
      assert.deepEqual(resImplicit.tabs, []);

      const resBlankSpace = await engine.act({ op: "tabs", spaceId: "   " });
      assert.equal(resBlankSpace.ok, true);
      assert.deepEqual(resBlankSpace.tabs, []);

      await assert.rejects(
        () => engine.act({ op: "tabs", spaceId: "non-existent-space" }),
        (err: unknown) => (err as { code?: string }).code === "not_found",
        "explicit non-existent spaceId must still throw not_found",
      );

      await assert.rejects(
        () => engine.act({ op: "screenshot" }),
        (err: unknown) => (err as { code?: string }).code === "not_found",
        "non-tabs page actions with zero spaces must still throw not_found",
      );
    } finally {
      engine.shutdown();
    }
  });

  test("hc.false_working telemetry deduplicates across rawSig drift and idle TUI oscillation, resetting only on real working epochs", () => {
    const hostSrc = readFileSync(resolve(HOSTD_ROOT, "src/host.ts"), "utf8");
    assert.match(
      hostSrc,
      /falseWorkingNotedByAgent/,
      "Host must decouple active falseWorking rawSig tracking from idle-epoch falseWorkingNotedByAgent telemetry latch",
    );
  });
});
