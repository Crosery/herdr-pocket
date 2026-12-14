import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { listFiles, readFileSlice, resolveInside } from "../src/files.ts";

const HOSTD_ROOT = resolve(import.meta.dirname, "..");

test("BUG-HOSTD-PORTAL-PUMP-AND-CREDIT-01: window watcher fences duplicate config pumps with pumpGen, uses per-watcher sentAtBySeq credit, and keeps crisp ABR quality floor", () => {
  const src = readFileSync(resolve(HOSTD_ROOT, "src/portal/index.ts"), "utf8");

  // 1. Per-watcher generation counter prevents duplicate pump loops when config arrives mid-capture
  assert.match(src, /pumpGen\?:\s*number;/);
  assert.match(src, /const myGen = \(w\.pumpGen \?\? 0\) \+ 1;\s*w\.pumpGen = myGen;/);
  assert.match(src, /w\.pumpGen !== myGen/);

  // 2. Credit check uses per-watcher sentAtBySeq.size instead of global windowSeq subtraction
  assert.match(src, /if \(w\.hasAck && w\.sentAtBySeq\.size >= maxInflight\)/);
  assert.doesNotMatch(
    src,
    /w\.lastSentSeq - w\.lastAckedSeq >= maxInflight/,
    "must not subtract global windowSeq per viewer (causes multi-window starvation)",
  );

  // 3. Window ABR quality floor stays >= 56 and recovers in 4 fast ACKs
  assert.match(src, /Math\.max\(w\.browser \? ABR_BROWSER_MIN_QUALITY : 56,/);
  assert.match(src, /if \(w\.fastStreak >= 4 && canResize\)/);
});

test("BUG-HOSTD-QUOTA-PARTIAL-WINDOW-01: Codex partial WHAM response preserves same-account missing window bars as stale without dropping them", () => {
  const usageSrc = readFileSync(resolve(HOSTD_ROOT, "src/usage.ts"), "utf8");
  assert.match(usageSrc, /const presentKeys = new Set\(rawBars\.map\(barKey\)\);/);
  assert.match(
    usageSrc,
    /!auth\.accountLabel \|\| !b\.account \|\| b\.account === auth\.accountLabel/,
    "partial-window retention must enforce same-account isolation",
  );
  assert.match(usageSrc, /missingPrev\.length > 0 \? \[\.\.\.rawBars, \.\.\.missingPrev\] : rawBars/);
});

test("BUG-HOSTD-FILES-HOST-LEVEL-01: host-level files.list and files.read work without agent while strictly enforcing privateDirs and credential boundaries", async () => {
  const dir = await realpath(mkdtempSync(join(tmpdir(), "pocket-host-files-0328-")));
  const outsideDir = await realpath(mkdtempSync(join(tmpdir(), "pocket-host-files-outside-0328-")));
  const outsideFile = join(outsideDir, "outside-secret.txt");
  const privateDir = join(dir, "pocket-config");
  mkdirSync(privateDir, { recursive: true });
  writeFileSync(join(dir, "tasks.md"), "# 排期清单\n1. 修复复制卡顿\n2. 补齐日历批量录入\n", "utf8");
  writeFileSync(join(dir, ".env"), "SECRET=topsecret", "utf8");
  writeFileSync(join(privateDir, "hostd.json"), "{\"token\":\"secret\"}", "utf8");
  writeFileSync(outsideFile, "outside-root", "utf8");

  const opts = { privateDirs: [privateDir], extraRoots: [dir] };
  try {
    // 1. Safe cwd validation + directory listing + file reading
    const safeRoot = (await resolveInside(dir, dir, opts)).real;
    const listed = await listFiles(safeRoot, {}, opts);
    assert.ok(listed.entries.some((e) => e.name === "tasks.md"), "should list normal text files");
    const readRes = await readFileSlice(safeRoot, { path: "tasks.md", offset: 0, maxBytes: 4096 }, opts);
    assert.equal(readRes.binary, false);
    assert.match(readRes.text ?? "", /补齐日历批量录入/);

    // 2. Private credential files & herdr-pocket config dirs MUST still be strictly forbidden
    await assert.rejects(
      readFileSlice(safeRoot, { path: ".env" }, opts),
      (e: Error & { code?: string }) => e.code === "forbidden",
    );
    await assert.rejects(
      readFileSlice(safeRoot, { path: join(privateDir, "hostd.json") }, opts),
      (e: Error & { code?: string }) => e.code === "forbidden",
    );
    await assert.rejects(
      resolveInside(safeRoot, outsideFile, opts),
      (e: Error & { code?: string }) => e.code === "forbidden",
    );

    // 3. host.ts wires host-level branch when agent is omitted
    const hostSrc = readFileSync(resolve(HOSTD_ROOT, "src/host.ts"), "utf8");
    assert.match(hostSrc, /files\.list host/);
    assert.match(hostSrc, /files\.read host/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  }
});
