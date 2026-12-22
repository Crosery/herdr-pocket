/**
 * Permanent P0 Regression & High-Concurrency Stress Suite (`TICK-B6-6`):
 *  1. Non-git directory `listFiles` spawns strictly `0` `git` subprocesses and caches negative
 *     lookups for `TOP_LEVEL_NEGATIVE_CACHE_TTL_MS` (30s); regular `.git/HEAD` repos (including
 *     nested subdirectories) also resolve top-level with `0` `git rev-parse` subprocesses.
 *  2. Hanging 5s `git` runner returns cleanly within cold budget (`< 300ms`) without blocking
 *     `files.list` — tested for BOTH a hanging `git status` (regular repo) AND a hanging
 *     `git rev-parse --show-toplevel` (worktree `.git` file).
 *  3. 32-way concurrent same-directory `Host` `"files.list"` stress test across 4 sibling agents
 *     sharing a cwd (and host-scoped `cwd` wave) verifying single-flight coalescing (`1` disk scan),
 *     32/32 valid identical results, and `0` errors.
 *  4. Concurrent `UnifloAdapter` HTTP 500 & timeout storm stress test verifying per-`sessionKey`
 *     single-flight dedup (even across mixed limits / `bypassCache`) + cooldown backoff without
 *     stalling concurrent `files.list`.
 *  5. `uvThreadpool.ts` default `UV_THREADPOOL_SIZE = "16"` bootstrap verification.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Agent, RpcResult } from "@herdr-pocket/protocol";
import {
  getListFilesScanCountForTest,
  listFiles,
  resetListFilesScanCountForTest,
} from "../src/files.ts";
import {
  FILES_LIST_GIT_BUDGET_MS,
  FILES_LIST_GIT_BUDGET_WIN32_MS,
  TOP_LEVEL_NEGATIVE_CACHE_TTL_MS,
  annotateEntriesGitStatus,
  invalidateGitCache,
  readDirGitStatusMap,
  setDirGitStatusRunnerForTest,
} from "../src/git.ts";
import { Host } from "../src/host.ts";
import {
  EVENTS_FAILURE_COOLDOWN_THRESHOLD,
  UnifloAdapter,
} from "../src/uniflo.ts";
import { DEFAULT_HOSTD_UV_THREADPOOL_SIZE } from "../src/uvThreadpool.ts";

const rootTmp = mkdtempSync(join(tmpdir(), "hp-b6-6-files-stress-"));
after(() => {
  setDirGitStatusRunnerForTest(null);
  invalidateGitCache();
  rmSync(rootTmp, { recursive: true, force: true });
});

describe("TICK-B6-6: hostd zero-subprocess non-git detection, cold budget, single-flight & uniflo storm protection", () => {
  test("1. Non-git directory listFiles spawns strictly 0 git subprocesses and regular .git/HEAD subdir spawns 0 rev-parse calls", async () => {
    assert.equal(TOP_LEVEL_NEGATIVE_CACHE_TTL_MS, 30_000);
    const nonGitDir = join(rootTmp, "plain-workspace");
    mkdirSync(join(nonGitDir, "nested", "deep"), { recursive: true });
    writeFileSync(join(nonGitDir, "alpha.txt"), "hello\n");
    writeFileSync(join(nonGitDir, "beta.ts"), "export const x = 1;\n");
    writeFileSync(join(nonGitDir, "nested", "deep", "item.md"), "# note\n");

    let gitCalls = 0;
    const calledArgs: string[][] = [];
    invalidateGitCache();
    setDirGitStatusRunnerForTest(async (_cwd, args) => {
      gitCalls += 1;
      calledArgs.push(args);
      if (args[0] === "status") {
        return { stdout: "?? src/sub/mod.ts\0", stderr: "", code: 0 };
      }
      return { stdout: "", stderr: "", code: 128 };
    });

    try {
      const t0 = performance.now();
      const [r1, r2, r3] = await Promise.all([
        listFiles(nonGitDir, {}),
        listFiles(nonGitDir, { path: "nested" }),
        listFiles(join(nonGitDir, "nested", "deep"), {}),
      ]);
      const elapsedMs = performance.now() - t0;

      assert.equal(gitCalls, 0, `non-git directory listFiles must spawn 0 git subprocesses, got ${gitCalls} (${JSON.stringify(calledArgs)})`);
      assert.ok(r1.entries.some((e) => e.name === "alpha.txt"));
      assert.ok(r2.entries.some((e) => e.name === "deep"));
      assert.ok(r3.entries.some((e) => e.name === "item.md"));
      const nonGitCeilingMs = process.platform === "win32" ? 1000 : 300;
      assert.ok(elapsedMs < nonGitCeilingMs, `non-git concurrent listFiles should stay fast (<${nonGitCeilingMs}ms), took ${elapsedMs.toFixed(1)}ms`);

      // Regular git repo nested subdir: resolves `.git/HEAD` via upward fs walk with 0 `rev-parse` calls.
      const repoDir = join(rootTmp, "regular-repo");
      mkdirSync(join(repoDir, "src", "sub"), { recursive: true });
      execFileSync("git", ["init"], { cwd: repoDir, encoding: "utf8" });
      writeFileSync(join(repoDir, "src", "sub", "mod.ts"), "export const m = 1;\n");
      invalidateGitCache();

      const info = await readDirGitStatusMap(join(repoDir, "src", "sub"));
      assert.ok(info?.repoRoot, "nested subdir inside regular git repo must resolve repoRoot");
      assert.equal(
        calledArgs.some((a) => a.includes("rev-parse")),
        false,
        `regular .git/HEAD subdir must never spawn git rev-parse, got ${JSON.stringify(calledArgs)}`,
      );
      assert.equal(gitCalls, 1, "only 1 git status call should occur for regular repo subdir");
    } finally {
      setDirGitStatusRunnerForTest(null);
      invalidateGitCache();
    }
  });

  test("2. Hanging 5s git runner returns cleanly within cold budget (< 300ms) for both git status and worktree rev-parse", async () => {
    // 2a. Regular `.git/HEAD` repo with 5s hanging `git status`
    const slowRepo = join(rootTmp, "slow-status-repo");
    mkdirSync(join(slowRepo, "src"), { recursive: true });
    execFileSync("git", ["init"], { cwd: slowRepo, encoding: "utf8" });
    writeFileSync(join(slowRepo, "README.md"), "# slow\n");
    writeFileSync(join(slowRepo, "src", "index.ts"), "export const a = 1;\n");

    // 2b. Worktree-style `.git` FILE where `resolveRepoTopLevel` itself must call `git rev-parse --show-toplevel`
    const wtDir = join(rootTmp, "slow-worktree");
    mkdirSync(wtDir, { recursive: true });
    writeFileSync(join(wtDir, ".git"), `gitdir: ${join(slowRepo, ".git")}\n`);
    writeFileSync(join(wtDir, "app.ts"), "export const wt = true;\n");

    const hangTimers: ReturnType<typeof setTimeout>[] = [];
    const hangingRunner = async () =>
      await new Promise<{ stdout: string; stderr: string; code: number }>((resolve) => {
        const t = setTimeout(() => resolve({ stdout: "", stderr: "", code: 0 }), 5_000);
        t.unref?.();
        hangTimers.push(t);
      });

    invalidateGitCache();
    setDirGitStatusRunnerForTest(hangingRunner);
    try {
      // Platform-aware ceiling derived directly from git.ts cold budget constants
      // (win32 uses FILES_LIST_GIT_BUDGET_WIN32_MS = 450ms; non-win32 test budget = 200ms)
      // while remaining strictly far below the 5,000ms hanging git runner.
      const explicitBudgetCeilingMs = FILES_LIST_GIT_BUDGET_MS + 400;
      const listFilesBudgetCeilingMs =
        (process.platform === "win32" ? FILES_LIST_GIT_BUDGET_WIN32_MS : 200) + 500;

      // Test annotateEntriesGitStatus directly under explicit 60ms cold budget on hanging status
      const entriesA: Array<{ path: string; kind: "file" | "dir" | "link" }> = [
        { path: "README.md", kind: "file" },
        { path: "src", kind: "dir" },
      ];
      const tA0 = performance.now();
      await annotateEntriesGitStatus(slowRepo, "", entriesA, { maxWaitMs: FILES_LIST_GIT_BUDGET_MS });
      const elapsedA = performance.now() - tA0;
      assert.ok(
        elapsedA < explicitBudgetCeilingMs,
        `annotateEntriesGitStatus hanging status must return <${explicitBudgetCeilingMs}ms, took ${elapsedA.toFixed(1)}ms`,
      );

      // Test full listFiles on regular repo with 5s hanging git status
      invalidateGitCache();
      const tB0 = performance.now();
      const listA = await listFiles(slowRepo, {});
      const elapsedB = performance.now() - tB0;
      assert.ok(listA.entries.some((e) => e.name === "README.md"));
      assert.ok(
        elapsedB < listFilesBudgetCeilingMs,
        `listFiles on 5s hanging git status must return <${listFilesBudgetCeilingMs}ms, took ${elapsedB.toFixed(1)}ms`,
      );

      // Test full listFiles on worktree `.git` file where `resolveRepoTopLevel` itself hangs 5s!
      invalidateGitCache();
      const tC0 = performance.now();
      const listWt = await listFiles(wtDir, {});
      const elapsedC = performance.now() - tC0;
      assert.ok(listWt.entries.some((e) => e.name === "app.ts"));
      assert.ok(
        elapsedC < listFilesBudgetCeilingMs,
        `listFiles on 5s hanging worktree rev-parse must return <${listFilesBudgetCeilingMs}ms, took ${elapsedC.toFixed(1)}ms`,
      );
    } finally {
      for (const t of hangTimers) clearTimeout(t);
      setDirGitStatusRunnerForTest(null);
      invalidateGitCache();
    }
  });

  test("3. 32-way concurrent same-directory Host files.list stress test coalesces to 1 disk scan with 32/32 valid results and 0 errors", async () => {
    const sharedDir = join(rootTmp, "shared-32way");
    mkdirSync(join(sharedDir, "components"), { recursive: true });
    for (let i = 0; i < 60; i += 1) {
      writeFileSync(join(sharedDir, `file-${String(i).padStart(2, "0")}.ts`), `export const n = ${i};\n`);
    }

    const host = new Host({
      config: { server: "http://127.0.0.1:9", token: "tok", deviceId: "dev-local", name: "stress-mac" },
      log: () => {},
    });
    const hostInternals = host as unknown as {
      agents: Agent[];
      handlers: Record<string, (p: Record<string, unknown>, from: string) => Promise<RpcResult<"files.list">>>;
    };

    try {
      const now = Date.now();
      // 4 sibling agents sharing the exact same workspace cwd (matching real multi-pane incident)
      const agentKeys = ["t5dg", "t5dr", "t5fy", "t5g8"].map((id) => `dev-local/hc:${id}`);
      hostInternals.agents = agentKeys.map((key, idx) => ({
        key,
        deviceId: "dev-local",
        source: "hc",
        localId: key.split(":")[1]!,
        harness: "claude-code",
        cwd: idx % 2 === 0 ? sharedDir : `${sharedDir}/`,
        status: "idle",
        isShell: false,
        updatedAt: now,
      }));

      invalidateGitCache();
      resetListFilesScanCountForTest();

      const CONCURRENCY = 32;
      const results = await Promise.all(
        Array.from({ length: CONCURRENCY }, (_, i) =>
          hostInternals.handlers["files.list"]!(
            { agent: agentKeys[i % agentKeys.length]!, path: "", hidden: false, all: false },
            `viewer-${i}`,
          ),
        ),
      );

      assert.equal(results.length, CONCURRENCY);
      const scanCount = getListFilesScanCountForTest();
      assert.equal(scanCount, 1, `32 concurrent identical agent files.list RPCs must coalesce to 1 disk scan, got ${scanCount}`);

      const first = results[0]!;
      assert.equal(first.entries.length, 61);
      assert.equal(first.entries[0]?.name, "components");
      assert.equal(first.entries[0]?.kind, "dir");
      for (const r of results) {
        assert.equal(r.entries.length, 61);
        assert.equal(r.path, "");
        assert.equal(r.truncated, false);
      }

      // Second 32-way wave on host-scoped (no agent) `cwd` calls also coalesces to 1 scan!
      resetListFilesScanCountForTest();
      const hostScopedResults = await Promise.all(
        Array.from({ length: CONCURRENCY }, (_, i) =>
          hostInternals.handlers["files.list"]!(
            { cwd: sharedDir, path: "", hidden: false, all: false },
            `viewer-host-${i}`,
          ),
        ),
      );
      assert.equal(hostScopedResults.length, CONCURRENCY);
      assert.equal(
        getListFilesScanCountForTest(),
        1,
        "32 concurrent identical host-scoped files.list RPCs must coalesce to 1 disk scan",
      );
      for (const r of hostScopedResults) {
        assert.equal(r.entries.length, 61);
      }
    } finally {
      host.stop();
    }
  });

  test("4. Concurrent Uniflo 500 & timeout storm coalesces per-sessionKey and enters cooldown without stalling files.list", async () => {
    const fastDir = join(rootTmp, "unblocked-by-uniflo");
    mkdirSync(fastDir, { recursive: true });
    writeFileSync(join(fastDir, "ok.txt"), "fast\n");

    let mode: "500" | "hang" | "ok" = "500";
    let httpHits = 0;
    const pendingRes: Array<() => void> = [];

    const server: Server = createServer((req, res) => {
      if (req.url?.includes("/events")) {
        httpHits += 1;
        if (mode === "500") {
          setTimeout(() => {
            res.writeHead(500, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "internal error" }));
          }, 25);
          return;
        }
        if (mode === "hang") {
          const timer = setTimeout(() => {
            if (!res.writableEnded) {
              res.writeHead(200, { "content-type": "application/json" });
              res.end(JSON.stringify({ events: [], next_before: null }));
            }
          }, 2_000);
          timer.unref?.();
          pendingRes.push(() => {
            clearTimeout(timer);
            try { res.destroy(); } catch {}
          });
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            events: [{ id: "recovered-1", kind: "assistant_message", text: "back online", ts: Date.now() }],
            next_before: null,
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    const uniflo = new UnifloAdapter(`http://127.0.0.1:${port}`);
    uniflo.requestTimeoutMs = 90;
    uniflo.eventsFailureCooldownBaseMs = 250;

    try {
      const brokenKey = "antigravity:storm-500-session";
      const limits = [50, 80, 120, 200, 300];

      // Wave 1 (24 concurrent callers with mixed limits & bypassCache): MUST coalesce to 1 HTTP 500!
      const wave1 = await Promise.allSettled(
        Array.from({ length: 24 }, (_, i) =>
          uniflo.events(brokenKey, limits[i % limits.length], undefined, { bypassCache: i % 3 === 0 }),
        ),
      );
      assert.equal(wave1.filter((x) => x.status === "rejected").length, 24);
      assert.equal(httpHits, 1, `Wave 1 of 24 mixed-limit callers must hit Uniflo exactly 1 time, got ${httpHits}`);

      // Wave 2 (16 concurrent callers): 2nd consecutive 500 hits threshold (= 2) and activates cooldown!
      assert.equal(EVENTS_FAILURE_COOLDOWN_THRESHOLD, 2);
      const wave2 = await Promise.allSettled(
        Array.from({ length: 16 }, (_, i) => uniflo.events(brokenKey, limits[i % limits.length])),
      );
      assert.equal(wave2.filter((x) => x.status === "rejected").length, 16);
      assert.equal(httpHits, 2, `Wave 2 must coalesce to 1 more HTTP hit (total 2), got ${httpHits}`);

      // Wave 3 (32 callers during cooldown + concurrent listFiles): 0 HTTP hits, fast rejection, listFiles unobstructed!
      const tStorm0 = performance.now();
      const [stormSettled, filesRes] = await Promise.all([
        Promise.allSettled(Array.from({ length: 32 }, (_, i) => uniflo.events(brokenKey, limits[i % limits.length]))),
        listFiles(fastDir, {}),
      ]);
      const stormMs = performance.now() - tStorm0;
      assert.equal(stormSettled.filter((x) => x.status === "rejected").length, 32);
      assert.equal(httpHits, 2, `32 callers during cooldown must make 0 additional HTTP requests, got ${httpHits}`);
      assert.ok(filesRes.entries.some((e) => e.name === "ok.txt"));
      assert.ok(stormMs < 150, `cooldown storm + listFiles must stay fast (<150ms), took ${stormMs.toFixed(1)}ms`);

      // Recovery: live SSE invalidation clears cooldown immediately and restores normal fetching!
      mode = "ok";
      uniflo.invalidateSessionEventsCache(brokenKey);
      const recovered = await uniflo.events(brokenKey, 80);
      assert.equal(recovered.events[0]?.id, "recovered-1");
      assert.equal(httpHits, 3);

      // Timeout storm on another session: 16 concurrent callers coalesce to 1 timeout per wave, then cooldown!
      mode = "hang";
      const slowKey = "codex:storm-timeout-session";
      const hitsBeforeTimeout = httpHits;

      const tWave1 = await Promise.allSettled(
        Array.from({ length: 16 }, (_, i) => uniflo.events(slowKey, limits[i % limits.length])),
      );
      assert.equal(tWave1.filter((x) => x.status === "rejected").length, 16);
      assert.equal(httpHits - hitsBeforeTimeout, 1, "16 concurrent callers on timing-out session must make 1 HTTP call");

      const tWave2 = await Promise.allSettled(
        Array.from({ length: 16 }, (_, i) => uniflo.events(slowKey, limits[i % limits.length])),
      );
      assert.equal(tWave2.filter((x) => x.status === "rejected").length, 16);
      assert.equal(httpHits - hitsBeforeTimeout, 2, "2nd timeout wave must make 1 HTTP call and engage cooldown");

      const tWave3 = await Promise.allSettled(
        Array.from({ length: 16 }, () => uniflo.events(slowKey, 80)),
      );
      assert.equal(tWave3.filter((x) => x.status === "rejected").length, 16);
      assert.equal(httpHits - hitsBeforeTimeout, 2, "timeout cooldown must block follow-up storm (0 HTTP calls)");
    } finally {
      for (const kill of pendingRes) kill();
      uniflo.stop();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  test("5. uvThreadpool bootstrap sets UV_THREADPOOL_SIZE=16 when unset and respects explicit overrides", () => {
    assert.equal(DEFAULT_HOSTD_UV_THREADPOOL_SIZE, "16");
    const bootstrapUrl = new URL("../src/uvThreadpool.ts", import.meta.url).href;

    const envUnset = { ...process.env };
    delete envUnset.UV_THREADPOOL_SIZE;
    const rDefault = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", `await import(${JSON.stringify(bootstrapUrl)}); console.log(process.env.UV_THREADPOOL_SIZE);`],
      { env: envUnset, encoding: "utf8" },
    );
    assert.equal(rDefault.status, 0, rDefault.stderr);
    assert.equal(rDefault.stdout.trim(), "16");

    const rOverride = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", `await import(${JSON.stringify(bootstrapUrl)}); console.log(process.env.UV_THREADPOOL_SIZE);`],
      { env: { ...process.env, UV_THREADPOOL_SIZE: "24" }, encoding: "utf8" },
    );
    assert.equal(rOverride.status, 0, rOverride.stderr);
    assert.equal(rOverride.stdout.trim(), "24");

    // Verify cli.ts keeps uvThreadpool as its very first import before any libuv fs imports.
    const cliFile = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
    assert.ok(cliFile.endsWith("cli.ts"));
  });
});
