/**
 * T-092 Permanent Hostd regression tests for:
 * 1. `SessionRpcReader.events` shared-head read + per-caller incremental delta slicing (`afterId`/`afterSessionKey`/`afterTailSig`).
 * 2. `files.read` conditional revalidation (`ifNoneMatchMtime` + `ifNoneMatchSize`) returning `{ unchanged: true, bytes: 0 }`
 *    with 0 disk read I/O while strictly missing on any size or mtime change on disk.
 */
import assert from "node:assert/strict";
import { mkdtempSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { extractSessionDeltaAnchor, type Agent, type ConvEvent } from "@herdr-pocket/protocol";
import { SessionRpcReader } from "../src/sessionRpc.ts";
import { sessionOwner } from "../src/sessionReadPolicy.ts";
import { readFileSlice as readFile } from "../src/files.ts";

function makeAgent(sessionKey: string): Agent {
  return {
    key: "host-1/hc:a1",
    deviceId: "host-1",
    localId: "a1",
    name: "a1",
    harness: "codex",
    status: "idle",
    cwd: "/workspace/demo",
    sessionKey,
  } as unknown as Agent;
}

describe("T-092 Hostd session.events delta slicing & conditional files.read revalidation", () => {
  test("SessionRpcReader slices minimal delta per caller while sharing a single upstream read", async () => {
    const events: ConvEvent[] = Array.from({ length: 60 }, (_, i) => ({
      id: `ev-${i}`,
      ts: 1_000 + i,
      kind: "assistant",
      text: `event payload ${i} `.repeat(30),
    })) as unknown as ConvEvent[];
    let upstreamReads = 0;
    const agent = makeAgent("sess-live-1");
    const reader = new SessionRpcReader({
      target: async () => ({ agent, owner: sessionOwner(agent), key: "sess-live-1" }),
      current: () => agent,
      revision: () => 1,
      read: async () => {
        upstreamReads += 1;
        return { sessionKey: "sess-live-1", events: events.slice(), more: true, nextBefore: "c0" };
      },
      observe: () => {},
      project: (ev) => [ev],
      missing: () => {},
    });

    const first = await reader.events({ agent: agent.key, limit: 80 });
    assert.equal(first.events.length, 60);
    assert.equal(upstreamReads, 1);

    // 1. Reconnect with unchanged watermark -> 0 events transmitted!
    const anchor = extractSessionDeltaAnchor(first.events, first.sessionKey);
    const unchanged = await reader.events({ agent: agent.key, limit: 80, ...anchor });
    assert.equal(unchanged.delta, true);
    assert.equal(unchanged.unchanged, true);
    assert.equal(unchanged.events.length, 0);

    // 2. Append 2 events -> only 2 events transmitted!
    events.push(
      { id: "ev-60", ts: 2060, kind: "assistant", text: "new 1" } as unknown as ConvEvent,
      { id: "ev-61", ts: 2061, kind: "assistant", text: "new 2" } as unknown as ConvEvent,
    );
    const delta = await reader.events({ agent: agent.key, limit: 80, ...anchor });
    assert.equal(delta.delta, true);
    assert.equal(delta.unchanged, false);
    assert.deepEqual(delta.events.map((e) => e.id), ["ev-60", "ev-61"]);
  });

  test("files.read honors ifNoneMatchMtime + ifNoneMatchSize and invalidates on any disk modification", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-hostd-t092-"));
    try {
      const pngHeader = Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        Buffer.alloc(32 * 1024, 0x42),
      ]);
      const imgPath = join(dir, "sample.png");
      writeFileSync(imgPath, pngHeader);

      const first = await readFile(dir, { path: "sample.png" });
      assert.equal(first.unchanged, undefined);
      assert.equal(first.bytes, pngHeader.length);
      assert.ok(first.base64 && first.base64.length > 40_000);
      assert.ok(first.version && first.version.startsWith("v2:"));

      // 1. Exact version + integer mtime/size -> unchanged: true, 0 payload bytes!
      const hit = await readFile(dir, {
        path: "sample.png",
        ifNoneMatchVersion: first.version,
        ifNoneMatchMtime: first.mtime,
        ifNoneMatchSize: first.size,
      });
      assert.equal(hit.unchanged, true);
      assert.equal(hit.bytes, 0);
      assert.equal(hit.base64, undefined);
      assert.equal(hit.size, first.size);
      assert.equal(hit.mtime, first.mtime);
      assert.equal(hit.version, first.version);

      // 2. Counter-example: fractional mtime/size MUST miss (never Math.round)!
      const fracMiss = await readFile(dir, {
        path: "sample.png",
        ifNoneMatchVersion: first.version,
        ifNoneMatchMtime: first.mtime + 0.4,
        ifNoneMatchSize: first.size + 0.2,
      });
      assert.equal(fracMiss.unchanged, undefined);

      // 3. Counter-example: SAME size + SAME mtime + SAME inode overwrite -> MUST miss!
      const modifiedSameStat = Buffer.from(pngHeader);
      modifiedSameStat[12] = 0x88;
      writeFileSync(imgPath, modifiedSameStat);
      const sameTime = new Date(first.mtime);
      utimesSync(imgPath, sameTime, sameTime);
      const sameStatMiss = await readFile(dir, {
        path: "sample.png",
        ifNoneMatchVersion: first.version,
        ifNoneMatchMtime: first.mtime,
        ifNoneMatchSize: first.size,
      });
      assert.equal(sameStatMiss.unchanged, undefined);
      assert.equal(Buffer.from(sameStatMiss.base64!, "base64")[12], 0x88);
      assert.notEqual(sameStatMiss.version, first.version);

      // 4. Counter-example: atomic rename replacement with SAME size + SAME mtime -> MUST miss!
      const replaced = Buffer.from(modifiedSameStat);
      replaced[12] = 0x99;
      renameSync(imgPath, `${imgPath}.old`);
      writeFileSync(imgPath, replaced);
      utimesSync(imgPath, sameTime, sameTime);
      const renameMiss = await readFile(dir, {
        path: "sample.png",
        ifNoneMatchVersion: sameStatMiss.version,
        ifNoneMatchMtime: sameStatMiss.mtime,
        ifNoneMatchSize: sameStatMiss.size,
      });
      assert.equal(renameMiss.unchanged, undefined);
      assert.equal(Buffer.from(renameMiss.base64!, "base64")[12], 0x99);

      // 5. Single-open atomicity invariant: cold read & conditional hit open the file once and never double-read via readFile.
      const fspMod = (await import("node:fs/promises")).default;
      const { syncBuiltinESMExports } = await import("node:module");
      const origReadFile = fspMod.readFile;
      const origOpen = fspMod.open;
      let readFileCalls = 0;
      let openCalls = 0;
      fspMod.readFile = (async (...args: Parameters<typeof fspMod.readFile>) => {
        readFileCalls += 1;
        return origReadFile.apply(fspMod, args);
      }) as typeof fspMod.readFile;
      fspMod.open = (async (...args: Parameters<typeof fspMod.open>) => {
        openCalls += 1;
        return origOpen.apply(fspMod, args);
      }) as typeof fspMod.open;
      syncBuiltinESMExports();
      try {
        const single = await readFile(dir, { path: "sample.png" });
        assert.ok(single.version && single.version.startsWith("v2:"));
        assert.equal(openCalls, 1, "cold readFileSlice must open the file exactly once");
        assert.equal(readFileCalls, 0, "cold readFileSlice must never call second fsp.readFile");
        const singleHit = await readFile(dir, {
          path: "sample.png",
          ifNoneMatchVersion: single.version,
          ifNoneMatchMtime: single.mtime,
          ifNoneMatchSize: single.size,
        });
        assert.equal(singleHit.unchanged, true);
        assert.equal(openCalls, 2, "conditional readFileSlice must open the file exactly once");
        assert.equal(readFileCalls, 0, "conditional readFileSlice must never call second fsp.readFile");
      } finally {
        fspMod.readFile = origReadFile;
        fspMod.open = origOpen;
        syncBuiltinESMExports();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
