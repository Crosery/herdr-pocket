import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { describe, test } from "node:test";
import type { Agent, AgentModelOption, ConvEvent } from "@herdr-pocket/protocol";
import { Host } from "../src/host.ts";
import { findCatalogMatch, readOmpLocalConfig, clearModelsCacheForTest } from "../src/models.ts";
import { scanAgentSlashCommands } from "../src/slash.ts";
import { readJsonlModelAndThinkingTail, UnifloAdapter, type UnifloSession } from "../src/uniflo.ts";

describe("hostd performance hot-path regressions (H1-H4 + live SSE coalescing)", () => {
  test("H1: UnifloAdapter.enrich() is pure in-memory cache read when async mode is active, and pre-filtered tail reader avoids parsing non-meta lines", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pocket-perf-h1-"));
    try {
      const jsonl = join(dir, "session.jsonl");
      const lines: string[] = [
        JSON.stringify({ type: "model_change", model: "claude-opus-5-5" }),
        JSON.stringify({ type: "thinking_level_change", thinkingLevel: "high" }),
      ];
      for (let i = 0; i < 300; i++) {
        lines.push(JSON.stringify({ type: "assistant", idx: i, text: `payload-${i}-${"x".repeat(140)}` }));
      }
      writeFileSync(jsonl, `${lines.join("\n")}\n`);

      // 1. Pre-filtered readJsonlModelAndThinkingTail extracts exact values fast.
      const t0 = performance.now();
      let res: ReturnType<typeof readJsonlModelAndThinkingTail> = {};
      for (let i = 0; i < 50; i++) {
        res = readJsonlModelAndThinkingTail(jsonl);
      }
      const tailMs = performance.now() - t0;
      assert.equal(res.model, "claude-opus-5-5");
      assert.equal(res.thinkingLevel, "high");
      assert.ok(tailMs < 40, `50x 64KB tail reads should stay fast with pre-filter, took ${tailMs.toFixed(2)}ms`);

      // 2. Live/async UnifloAdapter.enrich() performs ZERO sync FS reads on 100 rapid publishes and populates via async callback.
      const u = new UnifloAdapter("http://127.0.0.1:1");
      (u as unknown as { asyncTranscriptMeta: boolean }).asyncTranscriptMeta = true;
      let changed = 0;
      (u as unknown as { onChange: () => void }).onChange = () => {
        changed += 1;
      };
      const now = Date.now();
      u.sessions = [
        {
          key: "claude:h1-test",
          harness: "claude",
          cwd: "/w",
          source: jsonl,
          updated_at: now,
          status: "work",
          pid: 9001,
        } satisfies UnifloSession,
      ];
      const agent: Agent = {
        key: "d/hc:t1",
        deviceId: "d",
        source: "hc",
        localId: "t1",
        harness: "claude-code",
        cwd: "/w",
        status: "working",
        isShell: false,
        updatedAt: now,
      };
      const pids = new Map([[agent.key, 9001]]);

      // First synchronous enrich returns immediately without blocking on sync FS read (model populated asynchronously).
      const first = u.enrich([agent], pids);
      assert.equal(first[0]?.sessionKey, "claude:h1-test");
      assert.equal(first[0]?.model, undefined, "H1: enrich() in async mode must not synchronously read JSONL on the main loop");

      const e0 = performance.now();
      for (let i = 0; i < 100; i++) {
        u.enrich([agent], pids);
      }
      const enrich100Ms = performance.now() - e0;
      assert.ok(enrich100Ms < 15, `100x async enrich() must stay pure in-memory (<15ms), took ${enrich100Ms.toFixed(2)}ms`);

      // Wait briefly for async background refresh to complete and notify onChange().
      const deadline = Date.now() + 1000;
      while (changed === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.ok(changed >= 1, "H1: async background refresh must trigger onChange once metadata loads");
      const hydrated = u.enrich([agent], pids);
      assert.equal(hydrated[0]?.model, "claude-opus-5-5");
      assert.equal(hydrated[0]?.thinkingLevel, "high");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("H2: idle subscribed terminal triggers 0 refreshScreenQueues attaches, and sessionPollLiveMs >= 15s", async () => {
    const h = new Host({ config: { server: "http://127.0.0.1:9", token: "t", deviceId: "d", name: "test" }, log: () => {} });
    const x = h as unknown as {
      agents: Agent[];
      streamMeta: Map<string, { from: string; kind: string; agent: string }>;
      refreshScreenQueues: () => Promise<void>;
    };
    try {
      assert.ok(
        h.sessionPollLiveMs >= 15_000,
        `H2: sessionPollLiveMs should be >= 15000ms when SSE is healthy, got ${h.sessionPollLiveMs}`,
      );

      let screenReads = 0;
      h.hc.terminals.set("t-idle", {
        address: "t-idle",
        state: "live",
        status: { app: "claude-code", state: "idle" },
        status_ms: Date.now() - 60_000,
      });
      h.hc.snapshotWithMeta = async () => {
        screenReads += 1;
        return { text: "❯ ", cols: 80, rows: 24, altScreen: false, ansi: "" };
      };
      h.hc.read = async () => {
        screenReads += 1;
        return { text: "❯ " };
      };
      x.agents = [
        {
          key: "d/hc:t-idle",
          deviceId: "d",
          source: "hc",
          localId: "t-idle",
          harness: "claude-code",
          cwd: "/w",
          status: "idle",
          statusSince: Date.now() - 60_000,
          isShell: false,
          updatedAt: Date.now() - 60_000,
        },
      ];
      x.streamMeta.set("term-1", { from: "desktop", kind: "terminal", agent: "d/hc:t-idle" });

      await x.refreshScreenQueues();
      await x.refreshScreenQueues();
      assert.equal(screenReads, 0, "H2: open idle terminal stream must trigger 0 hcscreen attaches in refreshScreenQueues()");
    } finally {
      h.stop();
    }
  });

  test("H3: findCatalogMatch O(1) WeakMap CatalogIndex completes 150 lookups over 500 models in <3ms with 100% parity & readOmpLocalConfig caches by mtime", async () => {
    const providers = ["anthropic", "openai", "google", "deepseek", "xai", "moonshot", "xiaomi", "zhipu", "qwen", "minimax"];
    const catalog: AgentModelOption[] = [];
    for (let i = 0; i < 500; i++) {
      const prov = providers[i % providers.length]!;
      const tier = i % 5 === 0 ? "-fast" : i % 7 === 0 ? "-ultrafast" : "";
      const id = `${prov}/model-family-${Math.floor(i / 3)}${tier}`;
      catalog.push({ id, label: id, provider: prov, source: "catalog" });
    }
    const queries = Array.from({ length: 150 }, (_, i) => {
      if (i % 3 === 0) return catalog[(i * 3) % catalog.length]!.id;
      if (i % 3 === 1) return `model-family-${(i * 2) % 160}-fast`;
      return `${providers[i % providers.length]}/model-family-${(i * 2) % 160}-ultrafast`;
    });

    // Warm-up + measure 150 lookups against 500-model catalog.
    const t0 = performance.now();
    let hits = 0;
    for (const q of queries) {
      if (findCatalogMatch(q, catalog)) hits += 1;
    }
    const elapsedMs = performance.now() - t0;
    assert.ok(hits > 100, `expected >100 hits, got ${hits}`);
    assert.ok(elapsedMs < 3, `H3: 150x findCatalogMatch over 500 models must complete in <3ms (got ${elapsedMs.toFixed(2)}ms)`);

    // Verify exact parity for speed-tier & suffix resolution.
    const miniCatalog: AgentModelOption[] = [
      { id: "anthropic/claude-opus-5-5", label: "Opus", provider: "anthropic", source: "catalog" },
      { id: "anthropic-fast/claude-opus-5-5", label: "Opus Fast", provider: "anthropic", source: "catalog" },
      { id: "openai/gpt-6.2-astra", label: "Astra", provider: "openai", source: "catalog" },
    ];
    assert.equal(findCatalogMatch("claude-opus-5-5", miniCatalog)?.id, "anthropic/claude-opus-5-5");
    assert.equal(findCatalogMatch("anthropic/claude-opus-5-5-fast", miniCatalog)?.id, "anthropic-fast/claude-opus-5-5");
    assert.equal(findCatalogMatch("openai/gpt-6.2-astra-ultrafast", miniCatalog)?.id, "openai/gpt-6.2-astra");

    // Verify readOmpLocalConfig mtime cache invalidation.
    const home = mkdtempSync(join(tmpdir(), "pocket-perf-omp-"));
    try {
      clearModelsCacheForTest();
      const ompDir = join(home, ".omp", "agent");
      mkdirSync(ompDir, { recursive: true });
      const yml = join(ompDir, "config.yml");
      writeFileSync(yml, "defaultThinkingLevel: medium\nmodelRoles:\n  default: anthropic/claude-opus-5-5\n");
      const r1 = await readOmpLocalConfig(home);
      assert.equal(r1.defaultModel, "anthropic/claude-opus-5-5");
      assert.equal(r1.defaultThinking, "medium");

      const r2 = await readOmpLocalConfig(home);
      assert.equal(r2.defaultModel, "anthropic/claude-opus-5-5");

      writeFileSync(yml, "defaultThinkingLevel: high\nmodelRoles:\n  default: openai/gpt-6.2-astra\n  smol: openai/gpt-6.2-sol\n");
      const r3 = await readOmpLocalConfig(home);
      assert.equal(r3.defaultModel, "openai/gpt-6.2-astra");
      assert.equal(r3.defaultThinking, "high");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("H4 + Live SSE coalescing: live <local-command-stdout> carries real command name (/cost) & slash.ts deduplicates concurrent scans", async () => {
    const u = new UnifloAdapter("http://127.0.0.1:1");
    const S = "claude:live-coalesce-1111-1111-1111-111111111111";
    const got: Array<ConvEvent | null> = [];
    u.onEvents(S, (e) => got.push(e));
    const onLiveFrame = (u as unknown as { onLiveFrame: (f: string) => void }).onLiveFrame.bind(u);

    onLiveFrame(
      `data: ${JSON.stringify({
        type: "event",
        event: { id: "c1", session: S, ts: 5000, kind: "user_message", text: "<command-name>/cost</command-name>" },
      })}`,
    );
    onLiveFrame(
      `data: ${JSON.stringify({
        type: "event",
        event: {
          id: "c2",
          session: S,
          ts: 5050,
          kind: "user_message",
          text: "<local-command-stdout>Total cost: $0.42\nTokens: 32k</local-command-stdout>",
        },
      })}`,
    );

    const outEvent = got.find(
      (e): e is Extract<ConvEvent, { kind: "system" }> => Boolean(e && e.kind === "system" && e.subtype === "command_output"),
    );
    assert.ok(outEvent, "live SSE must emit command_output event");
    assert.equal(outEvent.summary, "/cost", "live SSE <local-command-stdout> must carry real command name '/cost', not generic '命令输出'");
    assert.match(outEvent.text, /Total cost: \$0\.42/);

    // Dismissed live output is suppressed.
    const beforeDismissed = got.length;
    onLiveFrame(
      `data: ${JSON.stringify({
        type: "event",
        event: { id: "c3", session: S, ts: 6000, kind: "user_message", text: "<command-name>/help</command-name>" },
      })}`,
    );
    onLiveFrame(
      `data: ${JSON.stringify({
        type: "event",
        event: { id: "c4", session: S, ts: 6020, kind: "user_message", text: "<local-command-stdout>Help dialog dismissed</local-command-stdout>" },
      })}`,
    );
    assert.equal(
      got.slice(beforeDismissed).some((e) => e?.kind === "system" && (e.subtype === "command_output" || e.subtype === "command_error")),
      false,
      "dismissed live command stdout must be dropped",
    );

    // Concurrent scanAgentSlashCommands calls return identical result cleanly (inflight dedup).
    const dir = mkdtempSync(join(tmpdir(), "pocket-perf-slash-"));
    try {
      mkdirSync(join(dir, ".claude", "commands"), { recursive: true });
      writeFileSync(join(dir, ".claude", "commands", "ping.md"), "---\ndescription: Ping check\n---\n");
      const [a, b, c] = await Promise.all([
        scanAgentSlashCommands("claude", dir, dir),
        scanAgentSlashCommands("claude", dir, dir),
        scanAgentSlashCommands("claude", dir, dir),
      ]);
      assert.strictEqual(a, b, "H4: concurrent scanAgentSlashCommands calls should share inflight promise/result");
      assert.strictEqual(b, c);
      assert.ok(a.some((x) => x.name === "/ping"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
