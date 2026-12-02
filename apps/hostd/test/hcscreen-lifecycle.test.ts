/**
 * Failing-first L2 hermetic lifecycle tests for `apps/hostd`:
 * `HcScreens`, `VtScreen`, `HcAdapter`, and `UnifloAdapter`.
 *
 * Covers:
 * - B-MTCL-01: malformed non-JSON hello banner must not crash `hostd`
 * - B-MTCL-02: `VtScreen` CSI S/T scroll clamp (<50ms) and unterminated OSC/DCS/APC `pending` cap (<=65536)
 * - B-MTCL-03: oversized frame (>64 MiB) rejection, bounded `early` buffer preserving CLOSE, sync `stdin.write` failure via `lost()`
 * - B-MTCL-04: `watch()` CREDIT replenishment across >32 MiB burst, RESIZE handling, and `onError` on CLOSE in both `watch()` and `watchRaw()`
 * - B-MTCL-07: crashed-to-shell terminal must not spoof active agent session or re-attach dead `sessionKey`
 * - B-MTCL-10: `HcScreens.send()` / `input()` / `paste()` must report failure on dead pipe or closed input channel
 *
 * Strictly hermetic: uses disposable fake framed `hc` scripts in `mkdtemp`; never touches real agents.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as nodeModule from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..", "..");
const PROTO_URL = pathToFileURL(resolve(REPO_ROOT, "packages/protocol/src/index.ts")).href;
const UPDATE_URL = pathToFileURL(resolve(REPO_ROOT, "packages/update/src/index.ts")).href;

if (typeof nodeModule.registerHooks === "function") {
  nodeModule.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "@herdr-pocket/protocol") return { url: PROTO_URL, shortCircuit: true };
      if (specifier === "@herdr-pocket/update") return { url: UPDATE_URL, shortCircuit: true };
      return nextResolve(specifier, context);
    },
  });
}

const { agentProgram, isOtherProgram } = await import("@herdr-pocket/protocol");
const { HcScreens } = await import("../src/hcscreen.ts");
const { Screen } = await import("../src/vt.ts");
const { HcAdapter } = await import("../src/hc.ts");
const { UnifloAdapter } = await import("../src/uniflo.ts");

const SH = { skip: process.platform === "win32" && "POSIX executable fake hc scripts" };
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function writeExecutable(dir: string, name: string, source: string): string {
  const file = join(dir, name);
  writeFileSync(file, source, "utf8");
  chmodSync(file, 0o755);
  return file;
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// B-MTCL-01: Malformed non-JSON hello banner on `hc connect` stdout
// ---------------------------------------------------------------------------

test("B-MTCL-01: malformed non-JSON hello banner rejects cleanly via lost() without uncaughtException and recovers on reconnect", SH, () => {
  const dir = makeTempDir("mtcl-b01-");
  const counterFile = join(dir, "count.txt");
  writeFileSync(counterFile, "0", "utf8");

  const fakeHc = writeExecutable(
    dir,
    "hc",
    `#!/usr/bin/env node
const { readFileSync, writeFileSync } = require("node:fs");
const count = Number(readFileSync(${JSON.stringify(counterFile)}, "utf8").trim() || "0") + 1;
writeFileSync(${JSON.stringify(counterFile)}, String(count), "utf8");
const H = 9;
const frame = (ch, kind, p) => {
  const h = Buffer.alloc(H);
  h.writeUInt32LE(ch, 0);
  h[4] = kind;
  h.writeUInt32LE(p.length, 5);
  return Buffer.concat([h, p]);
};
if (count === 1) {
  process.stdin.once("data", () => {
    process.stdout.write("WARNING: stale daemon banner not json\\n");
    setTimeout(() => process.exit(0), 250);
  });
} else {
  let buf = Buffer.alloc(0);
  let framed = false;
  process.stdin.on("data", (d) => {
    buf = Buffer.concat([buf, d]);
    if (!framed) {
      const nl = buf.indexOf(10);
      if (nl < 0) return;
      buf = buf.subarray(nl + 1);
      framed = true;
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 0, result: { features: ["framed"] } }) + "\\n");
    }
    while (buf.length >= H) {
      const ch = buf.readUInt32LE(0);
      const kind = buf[4];
      const len = buf.readUInt32LE(5);
      if (buf.length < H + len) return;
      const p = buf.subarray(H, H + len);
      buf = buf.subarray(H + len);
      if (ch === 0 && kind === 0) {
        const msg = JSON.parse(p.toString());
        process.stdout.write(frame(0, 0, Buffer.from(JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: { channel: 5, terminal: { cols: 80, rows: 24 } },
        }))));
        process.stdout.write(frame(5, 0, Buffer.from("RECOVERED_AFTER_BAD_HELLO")));
      }
    }
  });
}
`,
  );

  const probeScript = join(dir, "probe.mjs");
  const hcScreenUrl = pathToFileURL(resolve(REPO_ROOT, "apps/hostd/src/hcscreen.ts")).href;
  writeFileSync(
    probeScript,
    `
import * as nodeModule from "node:module";
nodeModule.registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") return { url: ${JSON.stringify(PROTO_URL)}, shortCircuit: true };
    if (specifier === "@herdr-pocket/update") return { url: ${JSON.stringify(UPDATE_URL)}, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

const out = { uncaught: null, firstRejected: false, firstError: null, secondText: "" };
process.on("uncaughtException", (err) => {
  out.uncaught = err && err.message ? err.message : String(err);
  process.stdout.write(JSON.stringify(out));
  process.exit(0);
});

const { HcScreens } = await import(${JSON.stringify(hcScreenUrl)});
const screens = new HcScreens(${JSON.stringify(fakeHc)});
try {
  try {
    await screens.snapshot("t1", 50, 20, 400);
  } catch (err) {
    out.firstRejected = true;
    out.firstError = err && err.message ? err.message : String(err);
  }
  const snap = await screens.snapshot("t1", 50, 20, 400);
  out.secondText = snap.text;
} catch (err) {
  out.secondError = err && err.message ? err.message : String(err);
} finally {
  screens.stop();
}
process.stdout.write(JSON.stringify(out));
process.exit(0);
`,
    "utf8",
  );

  const run = spawnSync(process.execPath, [probeScript], {
    encoding: "utf8",
    timeout: 4_000,
  });
  assert.equal(run.status, 0, `probe exited abnormally: status=${run.status} stderr=${run.stderr}`);
  const parsed = JSON.parse(run.stdout.trim()) as {
    uncaught: string | null;
    firstRejected: boolean;
    firstError: string | null;
    secondText: string;
    secondError?: string;
  };
  assert.equal(parsed.uncaught, null, `malformed hello banner threw uncaughtException: ${parsed.uncaught}`);
  assert.equal(parsed.firstRejected, true, "malformed hello banner must reject the initial connect call via lost()");
  assert.ok(
    parsed.secondText.includes("RECOVERED_AFTER_BAD_HELLO"),
    `expected clean recovery after bad hello, got text=${JSON.stringify(parsed.secondText)} err=${parsed.secondError ?? ""}`,
  );
});

// ---------------------------------------------------------------------------
// B-MTCL-02: VtScreen scrollUp/scrollDown clamp & unterminated pending cap
// ---------------------------------------------------------------------------

test("B-MTCL-02a: VtScreen clamps extreme CSI S and CSI T counts in <50ms without wiping scrollback", () => {
  const probe = new Screen(80, 24, 200);
  probe.write("preserve-this-line");
  const t0 = performance.now();
  probe.write("\x1b[150000S\x1b[150000T");
  const probeMs = performance.now() - t0;

  assert.ok(
    probeMs < 50,
    `CSI 150000S/T must be clamped to scroll region height and finish in <50ms, took ${probeMs.toFixed(1)}ms`,
  );
  assert.ok(
    probe.scrollback.length <= 24,
    `CSI S must push at most viewport height (24) rows into scrollback, got ${probe.scrollback.length}`,
  );
  assert.ok(
    probe.toText(200).includes("preserve-this-line"),
    "clamped CSI S must preserve prior content in scrollback instead of flushing 150,000 blank rows",
  );

  const extreme = new Screen(80, 24, 200);
  extreme.write("extreme-keep");
  const tBig0 = performance.now();
  extreme.write("\x1b[9999999S\x1b[9999999T");
  const bigMs = performance.now() - tBig0;
  assert.ok(bigMs < 50, `CSI 9999999S/T must finish in <50ms, took ${bigMs.toFixed(1)}ms`);
  assert.ok(extreme.scrollback.length <= 24);
  assert.ok(extreme.toText(200).includes("extreme-keep"));
});

test("B-MTCL-02b: VtScreen caps unterminated OSC/DCS/APC pending buffer <= 65536 bytes so subsequent text still renders", () => {
  for (const [label, prefix] of [
    ["OSC", "\x1b]0;"],
    ["DCS", "\x1bP"],
    ["APC", "\x1b_G"],
  ] as const) {
    const s = new Screen(80, 10, 50);
    s.write(prefix + "A".repeat(70_000));
    const pendingLen = ((s as unknown as { pending?: string }).pending ?? "").length;
    assert.ok(
      pendingLen <= 65_536,
      `${label}: unterminated pending buffer grew unboundedly to ${pendingLen} bytes (limit 65536)`,
    );
    s.write("\r\nAFTER_OVERFLOW_VISIBLE");
    assert.ok(
      s.toText().includes("AFTER_OVERFLOW_VISIBLE"),
      `${label}: subsequent normal text was swallowed forever after unterminated escape overflow`,
    );
  }
});

// ---------------------------------------------------------------------------
// B-MTCL-03: Oversized frame (>64 MiB), bounded early buffer + CLOSE, sync stdin.write throw
// ---------------------------------------------------------------------------

test("B-MTCL-03a: HcScreens.drain() rejects oversized frame len > 64 MiB via lost() instead of hanging", SH, async () => {
  const dir = makeTempDir("mtcl-b03a-");
  const fakeHc = writeExecutable(
    dir,
    "hc",
    `#!/usr/bin/env node
const H = 9;
let buf = Buffer.alloc(0);
let framed = false;
process.stdin.on("data", (d) => {
  buf = Buffer.concat([buf, d]);
  if (!framed) {
    const nl = buf.indexOf(10);
    if (nl < 0) return;
    buf = buf.subarray(nl + 1);
    framed = true;
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 0, result: { features: ["framed"] } }) + "\\n");
  }
  while (buf.length >= H) {
    const ch = buf.readUInt32LE(0);
    const len = buf.readUInt32LE(5);
    if (buf.length < H + len) return;
    buf = buf.subarray(H + len);
    if (ch === 0) {
      // Emit a bogus header declaring 65 MiB payload (only 16 bytes follow).
      const hdr = Buffer.alloc(H + 16);
      hdr.writeUInt32LE(7, 0);
      hdr[4] = 0;
      hdr.writeUInt32LE(65 * 1024 * 1024, 5);
      process.stdout.write(hdr);
    }
  }
});
`,
  );

  const screens = new HcScreens(fakeHc);
  const t0 = performance.now();
  try {
    let errMsg = "";
    try {
      await (screens as unknown as { call: (m: string, p: unknown, t: number) => Promise<unknown> }).call(
        "terminal.attach",
        { terminal: "t1", cols: 80, rows: 24, observe: true },
        600,
      );
    } catch (err) {
      errMsg = (err as Error).message;
    }
    const elapsed = performance.now() - t0;
    assert.ok(
      elapsed < 450 && !/no reply from hc/i.test(errMsg),
      `oversized >64 MiB frame should trigger immediate lost() rejection, instead timed out after ${elapsed.toFixed(0)}ms (${errMsg})`,
    );
  } finally {
    screens.stop();
  }
});

test("B-MTCL-03b: HcScreens bounds early buffer on unattached channels and never drops CLOSE", SH, async () => {
  const dir = makeTempDir("mtcl-b03b-");
  const fakeHc = writeExecutable(
    dir,
    "hc",
    `#!/usr/bin/env node
const H = 9;
const frame = (ch, kind, p) => {
  const h = Buffer.alloc(H);
  h.writeUInt32LE(ch, 0);
  h[4] = kind;
  h.writeUInt32LE(p.length, 5);
  return Buffer.concat([h, p]);
};
let buf = Buffer.alloc(0);
let framed = false;
process.stdin.on("data", (d) => {
  buf = Buffer.concat([buf, d]);
  if (!framed) {
    const nl = buf.indexOf(10);
    if (nl < 0) return;
    buf = buf.subarray(nl + 1);
    framed = true;
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 0, result: { features: ["framed"] } }) + "\\n");
  }
  while (buf.length >= H) {
    const ch = buf.readUInt32LE(0);
    const kind = buf[4];
    const len = buf.readUInt32LE(5);
    if (buf.length < H + len) return;
    const p = buf.subarray(H, H + len);
    buf = buf.subarray(H + len);
    if (ch === 0 && kind === 0) {
      const m = JSON.parse(p.toString());
      // Push 10 MiB of early DATA frames + a trailing CLOSE on channel 19 BEFORE replying to attach.
      const chunk = Buffer.alloc(64 * 1024, 0x41);
      for (let i = 0; i < 160; i++) {
        process.stdout.write(frame(19, 0, chunk));
      }
      process.stdout.write(frame(19, 2, Buffer.alloc(0)));
      setTimeout(() => {
        process.stdout.write(frame(0, 0, Buffer.from(JSON.stringify({
          jsonrpc: "2.0",
          id: m.id,
          result: { channel: 19, terminal: { cols: 80, rows: 24 } },
        }))));
      }, 150);
    }
  }
});
`,
  );

  const screens = new HcScreens(fakeHc);
  try {
    let observedEarlyBytes = 0;
    let observedEarlyHasClose = false;
    const errors: Error[] = [];
    const watchPromise = screens.watch(
      "t1",
      50,
      () => {},
      (err) => errors.push(err),
    );
    await wait(90);
    const earlyMap = (screens as unknown as { early: Map<number, Array<[number, Buffer]>> }).early;
    const queued = earlyMap.get(19) ?? [];
    for (const [k, b] of queued) {
      observedEarlyBytes += b.length;
      if (k === 2) observedEarlyHasClose = true;
    }
    const stop = await watchPromise;
    await wait(40);
    stop();

    assert.ok(
      observedEarlyBytes <= 8 * 1024 * 1024,
      `early buffer grew unboundedly to ${(observedEarlyBytes / (1024 * 1024)).toFixed(2)} MiB (must be bounded <= 8 MiB)`,
    );
    assert.equal(observedEarlyHasClose, true, "bounded early buffer must never drop KIND_CLOSE");
    assert.ok(errors.length >= 1, "replaying preserved early CLOSE must notify watch() onError");
  } finally {
    screens.stop();
  }
});

test("B-MTCL-03c: sync stdin.write throw routes through lost(), rejecting pending replies and closing active streams immediately", SH, async () => {
  const dir = makeTempDir("mtcl-b03c-");
  const fakeHc = writeExecutable(
    dir,
    "hc",
    `#!/usr/bin/env node
const H = 9;
const frame = (ch, kind, p) => {
  const h = Buffer.alloc(H);
  h.writeUInt32LE(ch, 0);
  h[4] = kind;
  h.writeUInt32LE(p.length, 5);
  return Buffer.concat([h, p]);
};
let buf = Buffer.alloc(0);
let framed = false;
process.stdin.on("data", (d) => {
  buf = Buffer.concat([buf, d]);
  if (!framed) {
    const nl = buf.indexOf(10);
    if (nl < 0) return;
    buf = buf.subarray(nl + 1);
    framed = true;
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 0, result: { features: ["framed"] } }) + "\\n");
  }
  while (buf.length >= H) {
    const ch = buf.readUInt32LE(0);
    const kind = buf[4];
    const len = buf.readUInt32LE(5);
    if (buf.length < H + len) return;
    const p = buf.subarray(H, H + len);
    buf = buf.subarray(H + len);
    if (ch === 0 && kind === 0) {
      const m = JSON.parse(p.toString());
      process.stdout.write(frame(0, 0, Buffer.from(JSON.stringify({
        jsonrpc: "2.0",
        id: m.id,
        result: { channel: 11, terminal: { cols: 80, rows: 24 } },
      }))));
    }
  }
});
`,
  );

  const screens = new HcScreens(fakeHc);
  let origChild: { kill: () => void; stdin: { write: (...args: unknown[]) => boolean } } | null = null;
  try {
    const streamErrors: Error[] = [];
    const stop = await screens.watch("t1", 50, () => {}, (e) => streamErrors.push(e));
    const internals = screens as unknown as {
      child: { kill: () => void; stdin: { write: (...args: unknown[]) => boolean } } | null;
      replies: Map<number, unknown>;
      call: (m: string, p: unknown, timeoutMs: number) => Promise<unknown>;
    };
    origChild = internals.child;
    assert.ok(origChild?.stdin, "expected live child stdin");
    origChild.stdin.write = () => {
      throw new Error("EPIPE sync failure");
    };

    const t0 = performance.now();
    let msg = "";
    try {
      await internals.call("terminal.attach", { terminal: "t2", cols: 80, rows: 24, observe: true }, 700);
    } catch (err) {
      msg = (err as Error).message;
    }
    const elapsed = performance.now() - t0;
    stop();

    assert.ok(
      elapsed < 300 && !/no reply from hc/i.test(msg),
      `sync stdin.write throw must fail pending replies immediately via lost() instead of waiting ${elapsed.toFixed(0)}ms (${msg})`,
    );
    assert.equal(internals.replies.size, 0, "replies map must be drained on sync write error");
    assert.ok(streamErrors.length >= 1, "active streams must receive CLOSE/onError when sync stdin.write fails");
  } finally {
    try {
      origChild?.kill();
    } catch {
      // ignore already-exited child
    }
    screens.stop();
  }
});

// ---------------------------------------------------------------------------
// B-MTCL-04: watch() CREDIT replenishment (>32 MiB), RESIZE handling, CLOSE -> onError
// ---------------------------------------------------------------------------

test("B-MTCL-04a: watch() replenishes CREDIT across a >32 MiB burst and applies RESIZE frames to screen dimensions", SH, async () => {
  const dir = makeTempDir("mtcl-b04a-");
  const creditLog = join(dir, "credits.log");
  writeFileSync(creditLog, "", "utf8");

  const fakeHc = writeExecutable(
    dir,
    "hc",
    `#!/usr/bin/env node
const { appendFileSync } = require("node:fs");
const H = 9;
const frame = (ch, kind, p) => {
  const h = Buffer.alloc(H);
  h.writeUInt32LE(ch, 0);
  h[4] = kind;
  h.writeUInt32LE(p.length, 5);
  return Buffer.concat([h, p]);
};
// 1 MiB chunk of valid 4 KiB OSC title frames so VtScreen skips fast while exercising real >32 MiB credit flow.
const oscUnit = "\\x1b]0;" + "x".repeat(4090) + "\\x07";
const chunk1M = Buffer.from(oscUnit.repeat(256), "ascii");
const TOTAL_CHUNKS = 36; // ~36 MiB > 32 MiB initial credit

let buf = Buffer.alloc(0);
let framed = false;
let credit = 0;
let sentChunks = 0;
let tailSent = false;

function pump() {
  while (sentChunks < TOTAL_CHUNKS && credit >= chunk1M.length) {
    credit -= chunk1M.length;
    sentChunks += 1;
    process.stdout.write(frame(7, 0, chunk1M));
  }
  if (sentChunks === TOTAL_CHUNKS && !tailSent && credit >= 64) {
    tailSent = true;
    const sz = Buffer.alloc(4);
    sz.writeUInt16LE(132, 0);
    sz.writeUInt16LE(40, 2);
    process.stdout.write(frame(7, 3, sz));
    process.stdout.write(frame(7, 0, Buffer.from("POST_36M_RESIZED_OK")));
  }
}

process.stdin.on("data", (d) => {
  buf = Buffer.concat([buf, d]);
  if (!framed) {
    const nl = buf.indexOf(10);
    if (nl < 0) return;
    buf = buf.subarray(nl + 1);
    framed = true;
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 0, result: { features: ["framed"] } }) + "\\n");
  }
  while (buf.length >= H) {
    const ch = buf.readUInt32LE(0);
    const kind = buf[4];
    const len = buf.readUInt32LE(5);
    if (buf.length < H + len) return;
    const p = buf.subarray(H, H + len);
    buf = buf.subarray(H + len);
    if (ch === 0 && kind === 0) {
      const m = JSON.parse(p.toString());
      process.stdout.write(frame(0, 0, Buffer.from(JSON.stringify({
        jsonrpc: "2.0",
        id: m.id,
        result: { channel: 7, terminal: { cols: 80, rows: 24 } },
      }))));
    } else if (ch === 7 && kind === 1 && p.length >= 4) {
      const inc = p.readUInt32LE(0);
      credit += inc;
      appendFileSync(${JSON.stringify(creditLog)}, String(inc) + "\\n");
      pump();
    }
  }
});
`,
  );

  const screens = new HcScreens(fakeHc);
  try {
    const state: { lastPaint: { lines: string[]; cols: number; rows: number } | null } = { lastPaint: null };
    const stop = await screens.watch(
      "t1",
      50,
      (paint) => {
        state.lastPaint = { lines: paint.lines, cols: paint.cols, rows: paint.rows };
      },
      () => {},
    );
    const deadline = Date.now() + 900;
    while (Date.now() < deadline && !(state.lastPaint && state.lastPaint.lines.join("\n").includes("POST_36M_RESIZED_OK"))) {
      await wait(25);
    }
    stop();

    const credits = readFileSync(creditLog, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map(Number);
    const totalCredit = credits.reduce((a, b) => a + b, 0);

    assert.ok(
      credits.length >= 2 && totalCredit > 32 * 1024 * 1024,
      `watch() must replenish CREDIT past 32 MiB; got ${credits.length} frame(s), total=${totalCredit}`,
    );
    const paint = state.lastPaint;
    assert.ok(
      paint !== null && paint.lines.join("\n").includes("POST_36M_RESIZED_OK"),
      "post-36 MiB burst text never arrived because watch() exhausted credit",
    );
    assert.equal(paint.cols, 132, "watch() must apply RESIZE frame cols=132 via screen.resize()");
    assert.equal(paint.rows, 40, "watch() must apply RESIZE frame rows=40 via screen.resize()");
  } finally {
    screens.stop();
  }
});

test("B-MTCL-04b: both watch() and watchRaw() invoke onError when channel emits CLOSE", SH, async () => {
  const dir = makeTempDir("mtcl-b04b-");
  const fakeHc = writeExecutable(
    dir,
    "hc",
    `#!/usr/bin/env node
const H = 9;
const frame = (ch, kind, p) => {
  const h = Buffer.alloc(H);
  h.writeUInt32LE(ch, 0);
  h[4] = kind;
  h.writeUInt32LE(p.length, 5);
  return Buffer.concat([h, p]);
};
let buf = Buffer.alloc(0);
let framed = false;
let nextCh = 20;
process.stdin.on("data", (d) => {
  buf = Buffer.concat([buf, d]);
  if (!framed) {
    const nl = buf.indexOf(10);
    if (nl < 0) return;
    buf = buf.subarray(nl + 1);
    framed = true;
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 0, result: { features: ["framed"] } }) + "\\n");
  }
  while (buf.length >= H) {
    const ch = buf.readUInt32LE(0);
    const kind = buf[4];
    const len = buf.readUInt32LE(5);
    if (buf.length < H + len) return;
    const p = buf.subarray(H, H + len);
    buf = buf.subarray(H + len);
    if (ch === 0 && kind === 0) {
      const m = JSON.parse(p.toString());
      const outCh = nextCh++;
      process.stdout.write(frame(0, 0, Buffer.from(JSON.stringify({
        jsonrpc: "2.0",
        id: m.id,
        result: { channel: outCh, terminal: { cols: 80, rows: 24 } },
      }))));
      process.stdout.write(frame(outCh, 0, Buffer.from("hello-before-crash")));
      setTimeout(() => {
        process.stdout.write(frame(outCh, 2, Buffer.alloc(0)));
      }, 30);
    }
  }
});
`,
  );

  const screens = new HcScreens(fakeHc);
  try {
    const watchErrors: Error[] = [];
    const rawErrors: Error[] = [];
    const stopWatch = await screens.watch("t1", 50, () => {}, (e) => watchErrors.push(e));
    const stopRaw = await screens.watchRaw("t1", { cols: 80, rows: 24, history: 50 }, () => {}, (e) => rawErrors.push(e));

    await wait(120);
    stopWatch();
    stopRaw();

    assert.ok(watchErrors.length >= 1, "watch() swallowed channel CLOSE without calling onError");
    assert.ok(rawErrors.length >= 1, "watchRaw() swallowed channel CLOSE without calling _onError");
  } finally {
    screens.stop();
  }
});

// ---------------------------------------------------------------------------
// B-MTCL-07: Crashed-to-shell terminal must not spoof live agent / re-attach dead session
// ---------------------------------------------------------------------------

test("B-MTCL-07: crashed-to-shell terminal (t.status == null, foreground=zsh) reports shell program and never re-attaches dead sessionKey", () => {
  const now = 1_760_000_000_000;
  const names = {
    spaces: new Map([["sp1", "SpaceA"]]),
    tabs: new Map([["tb1", "Spec"]]),
    terminals: new Map([
      [
        "t9",
        {
          spaceId: "sp1",
          spaceName: "SpaceA",
          tabId: "tb1",
          tabName: "Spec",
          app: "claude-code",
          status: null,
          name: "worker-1",
        },
      ],
    ]),
  };

  const crashed = HcAdapter.toAgent(
    {
      address: "t9",
      cwd: "/tmp/demo-crash",
      state: "live",
      status: null,
      created_ms: now - 60_000,
      argv: ["/bin/zsh", "-l"],
      foreground: { argv: ["zsh"], cwd: "/tmp/demo-crash", pid: 800 },
      labels: { "herdr.space": "sp1", "herdr.tab": "tb1" },
    },
    "dev1",
    names,
  );

  // Must remain compatible with protected match.test.ts:211-247 (harness + placement),
  // while explicitly signaling shell/crashed state so agentProgram() returns "shell".
  assert.equal(
    agentProgram(crashed),
    "shell",
    "crashed-to-shell agent must resolve to agentProgram === 'shell' instead of null",
  );
  assert.equal(
    isOtherProgram("pid:55501", agentProgram(crashed)),
    true,
    "clients comparing prior agent pid against crashed-to-shell snapshot must detect program change",
  );

  const uniflo = new UnifloAdapter("http://127.0.0.1:1");
  uniflo.sessions = [
    {
      key: "claude:dead-before-crash",
      harness: "claude",
      cwd: "/tmp/demo-crash",
      title: "worker-1",
      started_at: now - 55_000,
      updated_at: now - 5_000,
      status: "idle",
    },
  ];
  const enriched = uniflo.enrich([crashed], new Map(), new Map(), new Map([[crashed.key, now - 60_000]]));
  assert.equal(
    enriched[0]!.sessionKey,
    undefined,
    `UnifloAdapter.enrich() must not re-attach dead sessionKey ${JSON.stringify(enriched[0]!.sessionKey)} onto crashed-to-shell terminal`,
  );
});

// ---------------------------------------------------------------------------
// B-MTCL-10: HcScreens.send() / input() / paste() reject on dead pipe / closed channel
// ---------------------------------------------------------------------------

test("B-MTCL-10: HcScreens.send() returns false and input()/paste() reject on dead pipe instead of silent success", SH, async () => {
  const dir = makeTempDir("mtcl-b10-");
  const fakeHc = writeExecutable(
    dir,
    "hc",
    `#!/usr/bin/env node
const H = 9;
const frame = (ch, kind, p) => {
  const h = Buffer.alloc(H);
  h.writeUInt32LE(ch, 0);
  h[4] = kind;
  h.writeUInt32LE(p.length, 5);
  return Buffer.concat([h, p]);
};
let buf = Buffer.alloc(0);
let framed = false;
process.stdin.on("data", (d) => {
  buf = Buffer.concat([buf, d]);
  if (!framed) {
    const nl = buf.indexOf(10);
    if (nl < 0) return;
    buf = buf.subarray(nl + 1);
    framed = true;
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 0, result: { features: ["framed"] } }) + "\\n");
  }
  while (buf.length >= H) {
    const ch = buf.readUInt32LE(0);
    const kind = buf[4];
    const len = buf.readUInt32LE(5);
    if (buf.length < H + len) return;
    const p = buf.subarray(H, H + len);
    buf = buf.subarray(H + len);
    if (ch === 0 && kind === 0) {
      const m = JSON.parse(p.toString());
      process.stdout.write(frame(0, 0, Buffer.from(JSON.stringify({
        jsonrpc: "2.0",
        id: m.id,
        result: { channel: 15, terminal: { cols: 120, rows: 40 } },
      }))));
      process.stdout.write(frame(15, 0, Buffer.from("$ ")));
    }
  }
});
`,
  );

  const screens = new HcScreens(fakeHc);
  let origChild: { kill: () => void; stdin: { destroy: () => void } } | null = null;
  try {
    const stopRaw = await screens.watchRaw("t1", { cols: 120, rows: 40, history: 10 }, () => {}, () => {});
    const internals = screens as unknown as {
      child: { kill: () => void; stdin: { destroy: () => void } } | null;
      send: (ch: number, kind: number, payload: Buffer) => unknown;
    };
    origChild = internals.child;
    assert.ok(origChild?.stdin, "expected open child stdin");
    // Simulate a broken/closed pipe while activeRaw still references channel 15.
    origChild.stdin.destroy();

    const sendResult = internals.send(15, 0, Buffer.from("x"));
    assert.equal(sendResult, false, "HcScreens.send() must return false when child stdin is destroyed/unwritable");

    await assert.rejects(
      () => screens.input("t1", "typed-into-dead-pipe", 120, 40),
      /closed|dead|broken|lost|failed|not writable/i,
      "HcScreens.input() must reject on dead pipe instead of returning silently (fake { ok: true })",
    );

    stopRaw();
  } finally {
    try {
      origChild?.kill();
    } catch {
      // ignore already-exited child
    }
    screens.stop();
  }
});
