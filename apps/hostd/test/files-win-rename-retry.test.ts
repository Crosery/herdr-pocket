import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import * as filesMod from "../src/files.ts";

const root = mkdtempSync(join(tmpdir(), "hp-files-win-retry-"));
after(() => rmSync(root, { recursive: true, force: true }));

describe("files.write Windows NTFS concurrent rename & transient EPERM/EBUSY hardening", () => {
  test("renameWithTransientRetry recovers from transient Windows EPERM/EACCES/EBUSY and propagates permanent errors", async () => {
    const helper = (filesMod as Record<string, unknown>).renameWithTransientRetry as
      | ((
          from: string,
          to: string,
          opts?: {
            platform?: NodeJS.Platform;
            renameFn?: (a: string, b: string) => Promise<void>;
            delaysMs?: number[];
          },
        ) => Promise<void>)
      | undefined;
    assert.equal(typeof helper, "function", "renameWithTransientRetry must be exported for deterministic regression testing");

    // 1. Transient EPERM -> EBUSY -> EACCES -> success on win32
    const codes = ["EPERM", "EBUSY", "EACCES"];
    let calls = 0;
    await helper!("tmp-a", "dst-a", {
      platform: "win32",
      delaysMs: [1, 1, 1, 1],
      renameFn: async () => {
        const next = codes[calls++];
        if (next) {
          const err = new Error(`simulated ${next}`) as NodeJS.ErrnoException;
          err.code = next;
          throw err;
        }
      },
    });
    assert.equal(calls, 4);

    // 2. Permanent EPERM exhausts bounded retries and rethrows with code EPERM
    let permCalls = 0;
    await assert.rejects(
      helper!("tmp-b", "dst-b", {
        platform: "win32",
        delaysMs: [1, 1, 1],
        renameFn: async () => {
          permCalls += 1;
          const err = new Error("permanent EPERM") as NodeJS.ErrnoException;
          err.code = "EPERM";
          throw err;
        },
      }),
      (err: unknown) => (err as NodeJS.ErrnoException)?.code === "EPERM",
    );
    assert.equal(permCalls, 4, "1 initial attempt + 3 retries");

    // 3. Non-retryable error (EROFS) fails immediately without sleeping/retrying
    let rofsCalls = 0;
    await assert.rejects(
      helper!("tmp-c", "dst-c", {
        platform: "win32",
        delaysMs: [1, 1, 1],
        renameFn: async () => {
          rofsCalls += 1;
          const err = new Error("read-only fs") as NodeJS.ErrnoException;
          err.code = "EROFS";
          throw err;
        },
      }),
      (err: unknown) => (err as NodeJS.ErrnoException)?.code === "EROFS",
    );
    assert.equal(rofsCalls, 1);

    // 4. Non-win32 platforms do not mask real EPERM with retries
    let posixCalls = 0;
    await assert.rejects(
      helper!("tmp-d", "dst-d", {
        platform: "linux",
        delaysMs: [1, 1, 1],
        renameFn: async () => {
          posixCalls += 1;
          const err = new Error("posix EPERM") as NodeJS.ErrnoException;
          err.code = "EPERM";
          throw err;
        },
      }),
      (err: unknown) => (err as NodeJS.ErrnoException)?.code === "EPERM",
    );
    assert.equal(posixCalls, 1);
  });

  test("withWritePathLock serializes concurrent mutations to the same path (case-insensitively on win32) without blocking distinct paths", async () => {
    const withLock = (filesMod as Record<string, unknown>).withWritePathLock as
      | (<T>(pathKey: string, fn: () => Promise<T>, platform?: NodeJS.Platform) => Promise<T>)
      | undefined;
    assert.equal(typeof withLock, "function", "withWritePathLock must be exported");

    let activeSame = 0;
    let maxConcurrentSame = 0;
    await Promise.all(
      Array.from({ length: 16 }, (_, i) =>
        withLock!(
          i % 2 === 0 ? "C:\\Repo\\Race.JSON" : "c:\\repo\\race.json",
          async () => {
            activeSame += 1;
            if (activeSame > maxConcurrentSame) maxConcurrentSame = activeSame;
            await new Promise((r) => setTimeout(r, 2));
            activeSame -= 1;
          },
          "win32",
        ),
      ),
    );
    assert.equal(maxConcurrentSame, 1, "concurrent writes to the same file path must strictly serialize");

    // Distinct paths proceed concurrently
    let activeDistinct = 0;
    let maxConcurrentDistinct = 0;
    await Promise.all([
      withLock!("a.txt", async () => {
        activeDistinct += 1;
        maxConcurrentDistinct = Math.max(maxConcurrentDistinct, activeDistinct);
        await new Promise((r) => setTimeout(r, 15));
        activeDistinct -= 1;
      }),
      withLock!("b.txt", async () => {
        activeDistinct += 1;
        maxConcurrentDistinct = Math.max(maxConcurrentDistinct, activeDistinct);
        await new Promise((r) => setTimeout(r, 15));
        activeDistinct -= 1;
      }),
    ]);
    assert.equal(maxConcurrentDistinct, 2, "distinct paths should not block each other");
  });

  test("writeFileContent 60-way concurrent stress preserves valid JSON and leaves zero temp files", async () => {
    const target = "race-win-hardened.json";
    await filesMod.writeFileContent(root, { path: target, content: JSON.stringify({ step: 0 }) });
    const initial = await filesMod.readFileSlice(root, { path: target });

    const jobs: Array<Promise<string>> = [];
    for (let i = 1; i <= 30; i += 1) {
      jobs.push(
        filesMod
          .writeFileContent(root, {
            path: target,
            content: JSON.stringify({ step: i, payload: "w".repeat(512) }),
            force: true,
          })
          .then(() => "ok"),
      );
      jobs.push(
        filesMod
          .writeFileContent(root, {
            path: target,
            content: JSON.stringify({ stale: i }),
            expectedMtime: initial.mtime - 5000 - i,
          })
          .then(() => "unexpected")
          .catch((e) => ((e as { code?: string })?.code === "conflict" ? "conflict" : `err:${String(e)}`)),
      );
    }

    const results = await Promise.all(jobs);
    assert.equal(results.filter((x) => x === "ok").length, 30);
    assert.equal(results.filter((x) => x === "conflict").length, 30);

    const parsed = JSON.parse(readFileSync(join(root, target), "utf8")) as { step?: number };
    assert.equal(typeof parsed.step, "number");
    assert.deepEqual(
      readdirSync(root).filter((n) => n.startsWith(".herdr-pocket-tmp-")),
      [],
    );
  });
});
