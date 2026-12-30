/**
 * Permanent deterministic regression suite for `v0.3.46-beta.30` Hostd P0/P1/P2 fixes:
 * - B-03: HostLoadController adaptive backpressure, runBoundedWithYield slicing, AgentSnapshotDiffer, SSE replay yield
 * - B-04: session.children interactive priority + TimeoutError stale fallback / typed timeout (zero `internal` ERROR)
 * - B-06: files.read hard deadline + fast-stat not_found shortcut + bounded single-pass multi-suffix BFS
 * - B-11: hc.inline_quota_error Chinese prose/spec/schema exclusions + statusNote+kind dedup + FalseWorkingHysteresis
 * - B-12: session.events revision-supersede handoff (eliminates conflict storm) + same-CWD bind disambiguation & diag dedup
 * - B-15: toolUpdate automatic skip for package-manager-owned uniflo (single clear note, zero repeated failures)
 * - M-01: logbuf redactLine & LogBuffer nested data redaction for Unix/Windows/URL-encoded home paths
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import type { Agent, ConvEvent, SubSession } from "@herdr-pocket/protocol";
import {
  AgentSnapshotDiffer,
  HOST_BACKPRESSURE_MAX_BG_DEFERRALS,
  HOST_ELEVATED_JSON_WORKER_BYTES,
  HOST_PUBLISH_DEBOUNCE_CRITICAL_MS,
  HOST_PUBLISH_DEBOUNCE_NORMAL_MS,
  HOST_SCREEN_SCAN_CONCURRENCY_CRITICAL,
  HOST_SCREEN_SCAN_CONCURRENCY_NORMAL,
  HostLoadController,
  runBoundedWithYield,
} from "../src/hostBackpressure.ts";
import { FileReadDeadlineError, withFileReadDeadline } from "../src/fileReadBudget.ts";
import { clearSmartResolveCachesForTest, FilesError, smartResolveFile } from "../src/files.ts";
import { detectScreenInlineQuotaError } from "../src/hc.ts";
import { classifyRpcHandlerError, Host } from "../src/host.ts";
import {
  FALSE_WORKING_CLEAR_CONFIRM_FRAMES,
  FalseWorkingHysteresis,
  isSameInlineQuotaError,
} from "../src/inlineQuotaGuard.ts";
import { LogBuffer, redactLine } from "../src/logbuf.ts";
import { disambiguateSameCwdSessions, SessionBindDiagDeduper } from "../src/sessionBindDisambig.ts";
import { sessionOwner } from "../src/sessionReadPolicy.ts";
import { RpcFailure, SessionRpcReader } from "../src/sessionRpc.ts";
import { ToolUpdateManager } from "../src/toolUpdate.ts";
import { UnifloAdapter, type UnifloSession } from "../src/uniflo.ts";
import { consumeLiveStream, parseLiveFrame } from "../src/unifloStream.ts";
import {
  resolveEffectiveUnifloTimeoutMs,
  UNIFLO_JSON_WORKER_BYTES,
  UNIFLO_LOOPBACK_INTERACTIVE_CHILDREN_TIMEOUT_MS,
} from "../src/unifloTransport.ts";

function makeAgent(id: string, overrides: Partial<Agent> = {}): Agent {
  return {
    key: `host-b30/hc:${id}`,
    deviceId: "host-b30",
    source: "hc",
    localId: id,
    name: id,
    harness: "antigravity",
    status: "idle",
    cwd: "/workspace/demo",
    programPid: 5000,
    sessionKey: `antigravity:${id}`,
    updatedAt: 1_700_000_000_000,
    isShell: false,
    ...overrides,
  } as Agent;
}

describe("B-03: Event-loop backpressure, cooperative slicing & snapshot diffing", () => {
  test("HostLoadController applies hysteresis, adapts debounce/concurrency/offload, and bounds bg deferrals", () => {
    const ctrl = new HostLoadController({ warnLagMs: 400, criticalLagMs: 1500, clearConfirmSamples: 2, maxBgDeferrals: 3 });
    assert.equal(ctrl.pressure, "normal");
    assert.equal(ctrl.publishDebounceMs(), HOST_PUBLISH_DEBOUNCE_NORMAL_MS);
    assert.equal(ctrl.screenScanConcurrency(), HOST_SCREEN_SCAN_CONCURRENCY_NORMAL);
    assert.equal(ctrl.jsonWorkerOffloadBytes(UNIFLO_JSON_WORKER_BYTES), UNIFLO_JSON_WORKER_BYTES);

    // Spike to critical -> slows debounce, restricts scan width to 1, drops worker threshold to 64 KiB.
    assert.equal(ctrl.observeLag(1_800), "critical");
    assert.equal(ctrl.publishDebounceMs(), HOST_PUBLISH_DEBOUNCE_CRITICAL_MS);
    assert.equal(ctrl.screenScanConcurrency(), HOST_SCREEN_SCAN_CONCURRENCY_CRITICAL);
    assert.equal(ctrl.jsonWorkerOffloadBytes(UNIFLO_JSON_WORKER_BYTES), HOST_ELEVATED_JSON_WORKER_BYTES);

    // Background polls defer under critical load up to maxBgDeferrals, then allow 1 progress tick.
    assert.equal(ctrl.shouldDeferBackground("ports"), true);
    assert.equal(ctrl.shouldDeferBackground("ports"), true);
    assert.equal(ctrl.shouldDeferBackground("ports"), true);
    assert.equal(ctrl.shouldDeferBackground("ports"), false, "must not permanently starve background work");

    // Step-down requires 2 consecutive healthy samples per tier (no flapping on 1 good sample).
    assert.equal(ctrl.observeLag(20), "critical");
    assert.equal(ctrl.observeLag(20), "elevated");
    assert.equal(ctrl.observeLag(20), "elevated");
    assert.equal(ctrl.observeLag(20), "normal");

    // Active foreground interactive RPCs elevate priority without lag spikes.
    const end1 = ctrl.beginForegroundRpc();
    const end2 = ctrl.beginForegroundRpc();
    assert.equal(ctrl.shouldDeferBackground("screen"), true);
    end1();
    end2();
    assert.equal(ctrl.shouldDeferBackground("screen"), false);
    assert.ok(HOST_BACKPRESSURE_MAX_BG_DEFERRALS >= 2);
  });

  test("runBoundedWithYield bounds concurrency and yields cooperatively between slices", async () => {
    let active = 0;
    let peak = 0;
    let clock = 0;
    let yields = 0;
    const seen: number[] = [];

    await runBoundedWithYield(
      Array.from({ length: 24 }, (_, i) => i),
      3,
      async (item) => {
        active += 1;
        peak = Math.max(peak, active);
        clock += 5; // simulate 5ms sync work per item
        await Promise.resolve();
        seen.push(item);
        active -= 1;
      },
      {
        sliceBudgetMs: 8,
        now: () => clock,
        yieldFn: async () => { yields += 1; },
      },
    );

    assert.equal(seen.length, 24);
    assert.ok(peak <= 3, `peak concurrency ${peak} exceeded bound 3`);
    assert.ok(yields >= 8, `expected cooperative yields across 24x5ms work, got ${yields}`);
  });

  test("AgentSnapshotDiffer ignores updatedAt churn and detects meaningful field edits", () => {
    const differ = new AgentSnapshotDiffer();
    const a1 = makeAgent("t1", { status: "working", updatedAt: 100 });
    const a2 = makeAgent("t2", { status: "idle", updatedAt: 200 });
    assert.equal(differ.hasChanged([a1, a2]), true);
    assert.equal(differ.hasChanged([a1, a2]), false, "same references must not re-publish");
    assert.equal(differ.hasChanged([{ ...a1, updatedAt: 999 }, { ...a2, updatedAt: 888 }]), false, "updatedAt-only delta must not re-publish");
    assert.equal(differ.hasChanged([{ ...a1, status: "done" }, a2]), true, "status change must publish");
    differ.reset();
    assert.equal(differ.hasChanged([{ ...a1, status: "done" }, a2]), true, "reset forces next publish");
  });

  test("consumeLiveStream yields inside a single bursty chunk so foreground timers are not starved", async () => {
    const frames = Array.from({ length: 40 }, (_, i) => `id: ${i + 1}\ndata: {"type":"event","seq":${i + 1}}\n\n`).join("");
    const bigChunk = Buffer.from(frames, "utf8");
    const ac = new AbortController();
    let accepted = 0;
    let interleavedTimerRan = false;
    setImmediate(() => { interleavedTimerRan = true; });
    async function* singleChunk() { yield bigChunk; }
    await consumeLiveStream(
      singleChunk(),
      ac.signal,
      (frame) => {
        // Burn > 1ms per frame synchronously to force REPLAY_SLICE_MS trigger inside one chunk.
        const end = performance.now() + 0.5;
        while (performance.now() < end) { /* busy */ }
        return parseLiveFrame(Buffer.concat(frame.parts, frame.length).toString("utf8"));
      },
      () => { accepted += 1; },
    );
    assert.equal(accepted, 40);
    assert.equal(interleavedTimerRan, true, "event loop must yield inside a bursty SSE chunk");
  });
});

describe("B-04: session.children interactive priority & TimeoutError resilience", () => {
  test("UnifloAdapter.children uses interactive priority and 10s loopback timeout floor", async (t: TestContext) => {
    const u = new UnifloAdapter("http://127.0.0.1:7311", "");
    t.after(() => u.stop());
    const calls: Array<{ path: string; priority: string }> = [];
    u["get"] = async (path: string, priority = "interactive") => {
      calls.push({ path, priority });
      return [];
    };
    await u.children("antigravity:parent-1");
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.priority, "interactive", "session.children MUST use interactive lane, never background");
    assert.equal(
      resolveEffectiveUnifloTimeoutMs("http://127.0.0.1:7311", "/v1/sessions?q=parent%3Aantigravity%3Ap1&limit=64", "interactive", 5_000),
      UNIFLO_LOOPBACK_INTERACTIVE_CHILDREN_TIMEOUT_MS,
    );
  });

  test("Host session.children serves recent stale cache on TimeoutError and maps cold TimeoutError to typed timeout (never internal)", async (t: TestContext) => {
    const h = new Host({
      autoStartUniflo: false,
      log() {},
      config: { deviceId: "host-b30", name: "host-b30", server: "https://pocket.example.com", token: "fixture" },
    });
    t.after(() => h.stop());
    const a1 = makeAgent("a1", { sessionKey: "antigravity:p1" });
    const a2 = makeAgent("a2", { sessionKey: "antigravity:p2" });
    h["agents"] = [a1, a2];
    h["publish"] = () => {};
    h.sources = ["uniflo"];
    h.uniflo.live = false;
    h.uniflo.allowsListedChild = () => true;

    const sub: SubSession = { key: "antigravity:c1", parent: "antigravity:p1", harness: "antigravity", title: "worker", status: "working", updatedAt: 1000, children: 0 };
    let failNow = false;
    h.uniflo.children = async (parentKey) => {
      if (failNow) throw Object.assign(new Error("Request timed out after 5000ms"), { name: "TimeoutError" });
      return parentKey === "antigravity:p1" ? [sub] : [];
    };

    // Warm p1 cache, then force upstream TimeoutError after invalidating fresh TTL -> returns stale p1 cleanly!
    const warm = await h["handlers"]["session.children"]({ agent: a1.key }, "v1");
    assert.equal(warm.sessions.length, 1);
    failNow = true;
    h.uniflo.onChildrenChanged?.("antigravity:p1");
    const fallback = await h["handlers"]["session.children"]({ agent: a1.key }, "v1");
    assert.equal(fallback.sessions.length, 1);
    assert.equal(fallback.sessions[0]?.key, "antigravity:c1");

    // Cold p2 timeout -> throws typed RpcFailure("timeout"), NEVER `internal`!
    await assert.rejects(
      () => h["handlers"]["session.children"]({ agent: a2.key }, "v1"),
      (err: unknown) => err instanceof RpcFailure && err.code === "timeout",
    );
    assert.equal(
      classifyRpcHandlerError(Object.assign(new Error("Request timed out after 5000ms"), { name: "TimeoutError" })).code,
      "timeout",
    );
  });
});

describe("B-06: files.read fast-stat not_found, bounded single-pass BFS & hard deadline", () => {
  test("explicit missing concrete path returns not_found immediately without crawling 20 sibling worktrees", async () => {
    const root = mkdtempSync(join(tmpdir(), "hp-b30-files-"));
    try {
      clearSmartResolveCachesForTest();
      const mainRepo = join(root, "main");
      mkdirSync(join(mainRepo, "assets"), { recursive: true });
      mkdirSync(join(mainRepo, ".git", "worktrees"), { recursive: true });
      for (let i = 0; i < 20; i += 1) {
        const wt = join(root, `wt-${i}`);
        const wtMeta = join(mainRepo, ".git", "worktrees", `wt-${i}`);
        mkdirSync(join(wt, "deep", "a", "b"), { recursive: true });
        mkdirSync(wtMeta, { recursive: true });
        writeFileSync(join(wtMeta, "gitdir"), `${join(wt, ".git")}\n`);
        writeFileSync(join(wt, ".git"), `gitdir: ${wtMeta}\n`);
        for (let j = 0; j < 20; j += 1) writeFileSync(join(wt, "deep", "a", "b", `f-${j}.txt`), "x");
      }

      const missingAbs = join(mainRepo, "assets", "nonexistent-preview.png");
      const t0 = performance.now();
      await assert.rejects(
        () => smartResolveFile(mainRepo, missingAbs, { extraRoots: [root] }),
        (e: unknown) => e instanceof FilesError && e.code === "not_found",
      );
      const elapsedMs = performance.now() - t0;
      assert.ok(elapsedMs < 500, `missing concrete path took ${elapsedMs}ms (must fail fast in milliseconds)`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("withFileReadDeadline aborts stalled reads with FileReadDeadlineError -> RpcFailure timeout", async () => {
    let aborted = false;
    await assert.rejects(
      () =>
        withFileReadDeadline(30, (signal) => new Promise((_res, reject) => {
          signal.addEventListener("abort", () => {
            aborted = true;
            reject(signal.reason);
          });
        })),
      (e: unknown) => e instanceof FileReadDeadlineError && classifyRpcHandlerError(e).code === "timeout",
    );
    assert.equal(aborted, true);
  });
});

describe("B-11: Inline quota Chinese prose guard, statusNote+kind dedup & FalseWorkingHysteresis", () => {
  test("rejects Chinese conditional, spec, code-review, and schema field prose while keeping real CLI errors", () => {
    const falsePositives = [
      "若额度耗尽则自动切换到备用模型继续执行。\n>\n",
      "新增：当配额耗尽或请求过于频繁时走指数退避。\n>\n",
      "评审：quotaExceeded?: boolean 表示配额已耗尽状态。\n>\n",
      "日志里出现“额度已耗尽”字样时需要按 statusNote+kind 去重。\n>\n",
      "假如余额不足或触发限流，客户端应展示友好提示。\n>\n",
      "方案：如遇积分不足则暂停自动任务。\n>\n",
    ];
    for (const screen of falsePositives) {
      assert.equal(
        detectScreenInlineQuotaError(screen, { harness: "antigravity" }),
        null,
        `prose screen must NOT false-trigger inline quota error: ${JSON.stringify(screen)}`,
      );
    }

    const realError = detectScreenInlineQuotaError(
      "▲ You've reached your Google AI Ultra quota limit. Resets in 2h.\n>\n",
      { harness: "antigravity" },
    );
    assert.ok(realError);
    assert.equal(realError.kind, "quota");

    const realZhError = detectScreenInlineQuotaError(
      "⚠ 额度已耗尽，将于 2 小时后重置\n>\n",
      { harness: "antigravity" },
    );
    assert.ok(realZhError);
    assert.equal(realZhError.kind, "quota");

    assert.equal(isSameInlineQuotaError(realError, { ...realError }), true);
    assert.equal(isSameInlineQuotaError(realError, { ...realError, statusNote: "other" }), false);
  });

  test("FalseWorkingHysteresis suppresses single/double-frame flickers and clears after 3 consecutive non-false frames", () => {
    const hys = new FalseWorkingHysteresis(FALSE_WORKING_CLEAR_CONFIRM_FRAMES);
    assert.equal(FALSE_WORKING_CLEAR_CONFIRM_FRAMES, 3);
    assert.equal(hys.recordFalseWorking("a1", "done"), true, "first demotion logs once");
    assert.equal(hys.recordFalseWorking("a1", "done"), false, "repeat stays suppressed");

    // 1 or 2 transient clear frames (terminal repaint flicker) MUST NOT re-arm logging!
    assert.equal(hys.recordNotFalseWorking("a1"), false);
    assert.equal(hys.recordNotFalseWorking("a1"), false);
    assert.equal(hys.recordFalseWorking("a1", "done"), false, "flicker back after 2 clear frames must not re-log");

    // 3 consecutive clear frames confirm genuine working recovery -> next false_working logs cleanly.
    assert.equal(hys.recordNotFalseWorking("a1"), false);
    assert.equal(hys.recordNotFalseWorking("a1"), false);
    assert.equal(hys.recordNotFalseWorking("a1"), true);
    assert.equal(hys.recordFalseWorking("a1", "done"), true);

    // Explicit state clear (foreground turn start) resets immediately.
    hys.clear("a1");
    assert.equal(hys.has("a1"), false);
  });
});

describe("B-12: SessionRpcReader revision handoff & same-CWD bind disambiguation", () => {
  test("SessionRpcReader hands off superseded same-session revision reads instead of throwing conflict storm", async () => {
    const ag = makeAgent("a1", { sessionKey: "antigravity:s1" });
    let rev = 1;
    let releaseFirst!: () => void;
    const gate = new Promise<void>((r) => { releaseFirst = r; });
    let reads = 0;
    const projectedTexts: string[] = [];

    const reader = new SessionRpcReader({
      target: async () => ({ agent: ag, owner: sessionOwner(ag), key: ag.sessionKey! }),
      current: () => ag,
      revision: () => rev,
      read: async () => {
        reads += 1;
        if (reads === 1) {
          await gate;
          return { events: [{ id: "e1", ts: 1, session: ag.sessionKey!, kind: "assistant_message", text: "stale-rev1" } as ConvEvent], more: false, nextBefore: null };
        }
        return { events: [{ id: "e2", ts: 2, session: ag.sessionKey!, kind: "assistant_message", text: "fresh-rev2" } as ConvEvent], more: false, nextBefore: null };
      },
      observe: () => {},
      project: (e) => { projectedTexts.push("text" in e ? String(e.text ?? "") : ""); return [e]; },
      missing: () => {},
    });

    const viewerA = reader.events({ agent: ag.key, limit: 80 });
    await Promise.resolve();
    rev = 2; // SSE advanced while viewerA was in flight
    const viewerB = reader.events({ agent: ag.key, limit: 80 });
    releaseFirst();

    const [resA, resB] = await Promise.all([viewerA, viewerB]);
    const textOf = (ev: ConvEvent | undefined) => (ev && "text" in ev ? ev.text : undefined);
    assert.equal(textOf(resB.events[0]), "fresh-rev2");
    assert.equal(textOf(resA.events[0]), "fresh-rev2", "viewerA must seamlessly receive fresh rev2 page instead of conflict error");
    assert.deepEqual(projectedTexts, ["fresh-rev2"], "stale rev1 page must never be projected");
  });

  test("disambiguateSameCwdSessions binds via ancestor PID, active working pair, and strict birth proximity without guessing ties", () => {
    const base = 1_700_000_000_000;
    const a1 = makeAgent("t1", { sessionKey: undefined, programPid: 101, status: "working" });
    const a2 = makeAgent("t2", { sessionKey: undefined, programPid: 102, status: "idle" });
    const s1: UnifloSession = { key: "antigravity:s1", harness: "antigravity", cwd: "/workspace/demo", status: "work", started_at: base + 1_000, updated_at: base + 5_000 };
    const s2: UnifloSession = { key: "antigravity:s2", harness: "antigravity", cwd: "/workspace/demo", status: "idle", started_at: base + 60_000, updated_at: base + 65_000 };
    const matched = new Map<string, UnifloSession>();
    const used = new Set<string>();
    const born = new Map([[a1.key, base], [a2.key, base + 58_000]]);

    const bound = disambiguateSameCwdSessions({
      agents: [a1, a2],
      sessions: [s1, s2],
      matched,
      used,
      pids: new Map([[a1.key, 101], [a2.key, 102]]),
      effectiveBorn: (a) => born.get(a.key),
      isEligible: () => true,
    });
    assert.equal(bound, 2);
    assert.equal(matched.get(a1.key)?.key, "antigravity:s1");
    assert.equal(matched.get(a2.key)?.key, "antigravity:s2");

    // Genuine tie: two idle agents born at the same timestamp -> must NOT guess!
    const tA = makeAgent("ta", { sessionKey: undefined, programPid: 201, status: "idle" });
    const tB = makeAgent("tb", { sessionKey: undefined, programPid: 202, status: "idle" });
    const tieMatched = new Map<string, UnifloSession>();
    const tieBound = disambiguateSameCwdSessions({
      agents: [tA, tB],
      sessions: [
        { ...s1, key: "antigravity:tie1", status: "idle", started_at: base + 2_000 },
        { ...s2, key: "antigravity:tie2", status: "idle", started_at: base + 2_500 },
      ],
      matched: tieMatched,
      used: new Set(),
      pids: new Map([[tA.key, 201], [tB.key, 202]]),
      effectiveBorn: () => base,
      isEligible: () => true,
    });
    assert.equal(tieBound, 0, "genuine tie must never guess");

    // Diagnostic deduper suppresses identical repeat signature and downgrades 0-candidate no_fd_hit to info.
    const deduper = new SessionBindDiagDeduper(60_000);
    const first = deduper.decide(tA.key, { reason: "no_fd_hit", hasPid: true, hasFdHit: false, sameCwdPeers: 1, candidates: 0 }, 1000);
    assert.deepEqual(first, { emit: true, level: "info" });
    const repeat = deduper.decide(tA.key, { reason: "no_fd_hit", hasPid: true, hasFdHit: false, sameCwdPeers: 1, candidates: 0 }, 999_000);
    assert.equal(repeat.emit, false);
    const escalated = deduper.decide(tA.key, { reason: "same_cwd_ambiguous", hasPid: true, hasFdHit: false, sameCwdPeers: 2, candidates: 2 }, 999_000);
    assert.deepEqual(escalated, { emit: true, level: "warn" });
  });
});

describe("B-15: ToolUpdateManager skips package-manager uniflo automatically without repeated errors", () => {
  test("scheduleAutomatic and automatic runGuarded skip unregistered Homebrew/npm uniflo and log once", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "hp-b30-uniflo-upd-"));
    try {
      const bin = join(tmp, "uniflo");
      writeFileSync(bin, "#!/bin/sh\necho 'uniflo 0.2.10'\n", { mode: 0o755 });
      const logs: string[] = [];
      let runCmdCalls = 0;
      const mgr = new ToolUpdateManager({
        home: tmp,
        env: { UNIFLO_CONFIG_DIR: join(tmp, "empty-uniflo-conf") },
        platform: "darwin",
        arch: "arm64",
        getTools: () => ({ uniflo: "0.2.10", latest: { uniflo: "0.2.12" } }),
        setToolVersion() {},
        setLatestVersion() {},
        refreshUpstream: async () => {},
        getToolBin: () => bin,
        setToolBin() {},
        automaticEnabled: () => true,
        log: (m) => logs.push(m),
        runCmd: async () => { runCmdCalls += 1; return { code: 0, stdout: "", stderr: "" }; },
      });

      await mgr.scheduleAutomatic(["uniflo"]);
      await mgr.scheduleAutomatic(["uniflo"]);
      assert.equal(runCmdCalls, 0, "must never run uniflo update for package-manager install");
      assert.equal(logs.length, 1, "skip notice must be logged exactly once");

      const job = await mgr.startOrJoinUpdate({ targets: ["uniflo"], mode: "automatic" });
      assert.equal(job.completed[0]?.ok, true);
      assert.equal(job.completed[0]?.status, "up_to_date");
      assert.equal(logs.length, 1, "subsequent automatic checks must not spam duplicate logs");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("M-01: logbuf redactLine & LogBuffer redact plaintext and URL-encoded home paths", () => {
  test("redacts macOS, Linux, Windows, URL-encoded and double-encoded home paths in msg and nested data", () => {
    const raw = [
      "read /Users/alice/work/app.ts",
      "home /home/bob/repo/index.js",
      "win C:\\Users\\carol\\proj\\a.txt and D:/Users/dave/b.txt",
      "enc1 ?path=%2FUsers%2Falice%2Fsecret.png&token=hp_1234567890ab",
      "raw hp_9876543210zz",
      "enc2 %2fhome%2fbob%2ffile.md",
      "enc3 %252FUsers%252Fcharlie%252Fdoc.pdf",
      "enc4 C%3A%5CUsers%5Ccarol%5Cdoc.txt",
    ].join(" | ");
    const clean = redactLine(raw);
    for (const leaked of ["alice", "bob", "carol", "dave", "charlie", "hp_1234567890ab", "hp_9876543210zz"]) {
      assert.ok(!clean.includes(leaked), `redacted line leaked "${leaked}": ${clean}`);
    }
    assert.ok(clean.includes("~/work/app.ts"));
    assert.ok(clean.includes("~/repo/index.js"));
    assert.ok(clean.includes("token=***"));
    assert.ok(clean.includes("hp_***"));

    const buf = new LogBuffer(10);
    buf.push("info", "files", "opened /Users/alice/a.png", {
      nested: { path: "%2FUsers%2Fbob%2Fb.png", list: ["/home/carol/c.txt", "C:\\Users\\dave\\d.txt"] },
    });
    const entries = buf.take(10);
    const serialized = JSON.stringify(entries);
    for (const leaked of ["alice", "bob", "carol", "dave"]) {
      assert.ok(!serialized.includes(leaked), `LogBuffer nested data leaked "${leaked}": ${serialized}`);
    }
  });
});
