import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HcAdapter, encodeFastPtyKeys } from "../src/hc.ts";
import { HcScreens, scanApplicationCursorKeysMode } from "../src/hcscreen.ts";
import { Screen } from "../src/vt.ts";

const SH = { skip: process.platform === "win32" && "shell-script fakes" };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function makeTempHc(
  prefix: string,
  chunks: readonly string[],
  options?: { secondSnapshot?: string; chunkDelayMs?: number },
): { dir: string; bin: string; typed: string } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const bin = join(dir, "hc");
  const typed = join(dir, "typed");
  const countFile = join(dir, "attach-count");
  writeFileSync(typed, "");
  writeFileSync(countFile, "0");
  writeFileSync(
    bin,
    `#!/usr/bin/env node
const { appendFileSync, readFileSync, writeFileSync } = require("node:fs");
const H = 9;
const frame = (ch, kind, p) => {
  const h = Buffer.alloc(H);
  h.writeUInt32LE(ch, 0);
  h[4] = kind;
  h.writeUInt32LE(p.length, 5);
  return Buffer.concat([h, p]);
};
const chunks = ${JSON.stringify(chunks)};
const secondSnapshot = ${JSON.stringify(options?.secondSnapshot ?? null)};
const chunkDelayMs = ${JSON.stringify(options?.chunkDelayMs ?? 10)};
let buf = Buffer.alloc(0);
let framed = false;
let nextCh = 7;
const sendChunks = (ch, list) => {
  list.forEach((part, idx) => {
    setTimeout(() => {
      process.stdout.write(frame(ch, 0, Buffer.from(part)));
    }, idx * chunkDelayMs);
  });
};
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
    if (ch === 0) {
      const m = JSON.parse(p.toString());
      const assigned = nextCh++;
      const n = Number(readFileSync(${JSON.stringify(countFile)}, "utf8").trim() || "0") + 1;
      writeFileSync(${JSON.stringify(countFile)}, String(n));
      process.stdout.write(frame(0, 0, Buffer.from(JSON.stringify({
        jsonrpc: "2.0",
        id: m.id,
        result: { channel: assigned, automatic_input: true, terminal: { cols: m.params.cols, rows: m.params.rows } },
      }))));
      if (m.params.observe && n >= 2 && secondSnapshot !== null) {
        sendChunks(assigned, [secondSnapshot]);
      } else {
        sendChunks(assigned, chunks);
      }
    } else if (kind === 0) {
      appendFileSync(${JSON.stringify(typed)}, p);
    }
  }
});
`,
  );
  chmodSync(bin, 0o755);
  return { dir, bin, typed };
}

test("scanApplicationCursorKeysMode handles ?1h, ?1l, compound private modes, resets, and non-matching modes", () => {
  assert.equal(scanApplicationCursorKeysMode("\x1b[?1h", false), true);
  assert.equal(scanApplicationCursorKeysMode("\x1b[?1l", true), false);
  assert.equal(scanApplicationCursorKeysMode("\x1b[?01h", false), true);
  assert.equal(scanApplicationCursorKeysMode("\x1b[?01l", true), false);

  // Compound DEC private mode sequences
  assert.equal(scanApplicationCursorKeysMode("\x1b[?1;2004h", false), true);
  assert.equal(scanApplicationCursorKeysMode("\x1b[?2004;1h", false), true);
  assert.equal(scanApplicationCursorKeysMode("\x1b[?2004;1l", true), false);
  assert.equal(scanApplicationCursorKeysMode("\x1b[?1;1049;2004l", true), false);
  assert.equal(scanApplicationCursorKeysMode(Buffer.from("\x1b[?1;2004h", "ascii"), false), true);
  assert.equal(scanApplicationCursorKeysMode(Buffer.from("\x1b[?2004;1l", "ascii"), true), false);

  // Full (RIS) and soft (DECSTR) resets clear DECCKM
  assert.equal(scanApplicationCursorKeysMode("\x1bc", true), false);
  assert.equal(scanApplicationCursorKeysMode("\x1b[!p", true), false);

  // Sequential transitions within one chunk resolve left-to-right
  assert.equal(scanApplicationCursorKeysMode("\x1b[?1h...\x1b[?1l", false), false);
  assert.equal(scanApplicationCursorKeysMode("\x1b[?1l...\x1b[?1h", true), true);
  assert.equal(scanApplicationCursorKeysMode("\x1b[?1h...\x1bc", false), false);

  // Unrelated sequences must preserve previous state without false positives
  for (const seq of ["\x1b[?1049h", "\x1b[?2004h", "\x1b[?1000h", "\x1b[?2026l", "\x1b[1h", "\x1b[?1m", "plain"]) {
    assert.equal(scanApplicationCursorKeysMode(seq, true), true, `expected ${JSON.stringify(seq)} to preserve true`);
    assert.equal(scanApplicationCursorKeysMode(seq, false), false, `expected ${JSON.stringify(seq)} to preserve false`);
  }
});

test("encodeFastPtyKeys switches arrows between CSI (normal) and SS3 (DECCKM) while keeping other keys unchanged", () => {
  assert.equal(encodeFastPtyKeys(["up", "down", "right", "left"]), "\x1b[A\x1b[B\x1b[C\x1b[D");
  assert.equal(
    encodeFastPtyKeys(["up", "down", "right", "left"], { applicationCursorKeys: false }),
    "\x1b[A\x1b[B\x1b[C\x1b[D",
  );
  assert.equal(
    encodeFastPtyKeys(["up", "down", "right", "left"], { applicationCursorKeys: true }),
    "\x1bOA\x1bOB\x1bOC\x1bOD",
  );
  assert.equal(
    encodeFastPtyKeys(["up", "enter", "shift+tab", "ctrl+c", "a"], { applicationCursorKeys: true }),
    "\x1bOA\r\x1b[Z\x03a",
  );
  assert.equal(encodeFastPtyKeys([]), null);
  assert.equal(encodeFastPtyKeys(["shift+f2"], { applicationCursorKeys: true }), null);
});

test("vt Screen tracks DECCKM via ?1h, compound modes, ?1l, RIS, and DECSTR", () => {
  const screen = new Screen(80, 24);
  assert.equal(screen.applicationCursorKeys, false);
  screen.write("\x1b[?2004;1h");
  assert.equal(screen.applicationCursorKeys, true);
  assert.equal(screen.bracketedPaste, true);
  screen.write("\x1b[?1049h");
  assert.equal(screen.applicationCursorKeys, true);
  screen.write("\x1b[?1l");
  assert.equal(screen.applicationCursorKeys, false);
  screen.write("\x1b[?1h\x1b[!p");
  assert.equal(screen.applicationCursorKeys, false);
  screen.write("\x1b[?1h\x1bc");
  assert.equal(screen.applicationCursorKeys, false);
});

test("HcScreens snapshot preserves sticky DECCKM state and tracks split compound sequences", SH, async () => {
  const fx = makeTempHc("hc-decckm-snap-", ["\x1b[?1;200", "4h> picker"], { secondSnapshot: "repaint only" });
  const screens = new HcScreens(fx.bin);
  try {
    const snap1 = await screens.snapshot("t1", 0, 40, 500);
    assert.equal(snap1.applicationCursorKeys, true);
    assert.equal(screens.isApplicationCursorKeys("t1"), true);

    const snap2 = await screens.snapshot("t1", 0, 40, 500);
    assert.equal(snap2.applicationCursorKeys, false);
    assert.equal(screens.isApplicationCursorKeys("t1"), true, "observe-only repaint without mode tokens must not clobber true");
  } finally {
    screens.stop();
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("HcScreens watch tracks live split ?1h/?1l transitions without clobbering on unrelated paints", SH, async () => {
  const fx = makeTempHc("hc-decckm-watch-", ["\x1b[?1;200", "4hmenu", "still open", "\x1b[?2004;", "1ldone"], {
    chunkDelayMs: 35,
  });
  const screens = new HcScreens(fx.bin);
  let stopWatch: (() => void) | null = null;
  try {
    stopWatch = await screens.watch("t1", 0, () => undefined, () => undefined);
    await wait(65);
    assert.equal(screens.isApplicationCursorKeys("t1"), true);
    await wait(40);
    assert.equal(screens.isApplicationCursorKeys("t1"), true);
    await wait(90);
    assert.equal(screens.isApplicationCursorKeys("t1"), false);
  } finally {
    stopWatch?.();
    screens.stop();
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("HcAdapter.keys emits SS3 arrow sequences on the very first cold press when DECCKM ?1h is active", SH, async () => {
  const fx = makeTempHc("hc-decckm-keys-", ["\x1b[?2004h\x1b[?1h> "]);
  const hc = new HcAdapter(fx.bin);
  hc.terminals.set("t1", {
    address: "t1",
    state: "live",
    cols: 100,
    rows: 30,
    labels: {},
  });
  try {
    await hc.keys("t1", ["up", "down"]);
    await wait(80);
    assert.equal(readFileSync(fx.typed, "utf8"), "\x1bOA\x1bOB");
  } finally {
    hc.stop();
    rmSync(fx.dir, { recursive: true, force: true });
  }
});
