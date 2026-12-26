import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { HcAdapter } from "../src/hc.ts";
import { HcScreens, type ScreenLines } from "../src/hcscreen.ts";
import { parseHcSizeEvent, resolveInputAttachSize } from "../src/hcScreenSize.ts";
import { Screen } from "../src/vt.ts";

const SH = { skip: process.platform === "win32" && "shell-script fakes" };
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("parseHcSizeEvent and resolveInputAttachSize handle hc size payloads and prefer live known dimensions", () => {
  assert.deepEqual(parseHcSizeEvent({ type: "size", terminal: "t1", data: { cols: 148, rows: 44 } }), {
    terminal: "t1",
    cols: 148,
    rows: 44,
  });
  assert.deepEqual(parseHcSizeEvent({ type: "size", terminal: "t2", cols: 120, rows: 36 }), {
    terminal: "t2",
    cols: 120,
    rows: 36,
  });
  assert.equal(parseHcSizeEvent({ type: "title", terminal: "t1", data: { title: "hi" } }), null);
  assert.equal(parseHcSizeEvent({ type: "size", terminal: "t1", data: { cols: 0, rows: 24 } }), null);

  // Known live size beats stale/default caller cols/rows.
  assert.deepEqual(resolveInputAttachSize({ cols: 164, rows: 48 }, 100, 30), {
    cols: 164,
    rows: 48,
    probeFirst: false,
  });
  assert.deepEqual(resolveInputAttachSize({ cols: 164, rows: 48 }, 80, 24), {
    cols: 164,
    rows: 48,
    probeFirst: false,
  });
  // Explicit caller size with no known size attaches once without probing.
  assert.deepEqual(resolveInputAttachSize(undefined, 202, 47), {
    cols: 202,
    rows: 47,
    probeFirst: false,
  });
  // Neither known nor explicit size triggers read-only observe probe first.
  assert.deepEqual(resolveInputAttachSize(undefined, undefined, undefined), {
    cols: 80,
    rows: 24,
    probeFirst: true,
  });
});

test("HcAdapter forwards JSON-RPC size events to active watch() without resync and HcScreens.openInputEntry never blind-resizes a cold PTY to 80x24", SH, async () => {
  const dir = makeTempDir("issue131-hc-size-");
  const bin = join(dir, "hc");
  const attachesLog = join(dir, "attaches.jsonl");
  const closedLog = join(dir, "closed.jsonl");
  writeFileSync(attachesLog, "");
  writeFileSync(closedLog, "");

  writeFileSync(
    bin,
    `#!/usr/bin/env node
const { appendFileSync } = require("node:fs");
const H = 9;
const frame = (ch, kind, p) => { const h = Buffer.alloc(H); h.writeUInt32LE(ch, 0); h[4] = kind; h.writeUInt32LE(p.length, 5); return Buffer.concat([h, p]); };
let buf = Buffer.alloc(0), framed = false, nextCh = 10;
const liveSizes = { "t-watch": { cols: 100, rows: 30 }, "t-cold": { cols: 172, rows: 51 }, "t-known": { cols: 156, rows: 46 } };
process.stdin.on("data", (d) => {
  buf = Buffer.concat([buf, d]);
  if (!framed) {
    const nl = buf.indexOf(10); if (nl < 0) return;
    buf = buf.subarray(nl + 1); framed = true;
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 0, result: { features: ["framed"] } }) + "\\n");
  }
  while (buf.length >= H) {
    const ch = buf.readUInt32LE(0), kind = buf[4], len = buf.readUInt32LE(5);
    if (buf.length < H + len) return;
    const p = buf.subarray(H, H + len); buf = buf.subarray(H + len);
    if (ch === 0) {
      const m = JSON.parse(p.toString());
      appendFileSync(${JSON.stringify(attachesLog)}, JSON.stringify(m.params) + "\\n");
      const assigned = ++nextCh;
      const sz = liveSizes[m.params.terminal] || { cols: m.params.cols, rows: m.params.rows };
      process.stdout.write(frame(0, 0, Buffer.from(JSON.stringify({
        jsonrpc: "2.0",
        id: m.id,
        result: { channel: assigned, terminal: { cols: sz.cols, rows: sz.rows } },
      }))));
      if (!m.params.observe || m.params.history > 0) {
        process.stdout.write(frame(assigned, 0, Buffer.from("line1\\r\\nline2\\r\\nline3\\r\\n")));
      }
    } else if (kind === 2) {
      appendFileSync(${JSON.stringify(closedLog)}, String(ch) + "\\n");
    }
  }
});
`,
  );
  chmodSync(bin, 0o755);

  const hc = new HcAdapter(bin);
  const hx = hc as unknown as {
    onLine: (line: string) => void;
    setAll: (list: Array<Record<string, unknown>>) => void;
    resync: () => void;
    screens: HcScreens;
  };

  let resyncCalls = 0;
  hx.resync = () => {
    resyncCalls += 1;
  };

  try {
    // 1. setAll seeds knownSizes for terminals.
    hx.setAll([
      { address: "t-watch", cols: 100, rows: 30, state: "live" },
      { address: "t-known", cols: 156, rows: 46, state: "live" },
    ]);

    const paints: ScreenLines[] = [];
    const stopWatch = await hc.watch(
      "t-watch",
      50,
      (paint) => paints.push(paint),
      () => {},
    );
    await wait(160);
    assert.ok(paints.length >= 1, "initial watch paint received");
    assert.equal(paints[paints.length - 1]!.cols, 100);
    assert.equal(paints[paints.length - 1]!.rows, 30);

    // 2. JSON-RPC `size` event updates HcTerminal AND pushes resize directly into active watch() without calling resync().
    hx.onLine(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "event",
        params: { type: "size", terminal: "t-watch", data: { cols: 142, rows: 42 } },
      }),
    );
    await wait(160);
    assert.equal(resyncCalls, 0, "size event must not spam terminal.list resync()");
    assert.equal(hc.terminals.get("t-watch")?.cols, 142);
    assert.equal(hc.terminals.get("t-watch")?.rows, 42);
    assert.equal(paints[paints.length - 1]!.cols, 142, "active watch() received updated cols");
    assert.equal(paints[paints.length - 1]!.rows, 42, "active watch() received updated rows");
    stopWatch();

    // 3. openInputEntry with live knownSizes prefers 156x46 over stale caller 80x24 or 90x25.
    await hx.screens.input("t-known", "x", 90, 25);
    // 4. Cold openInputEntry with neither knownSizes nor explicit cols/rows probes observe:true, history:0 first,
    // closes the probe channel, then attaches observe:false, resumed:true at probed 172x51 (never 80x24).
    await hx.screens.input("t-cold", "y");
    await wait(80);

    const attaches = readFileSync(attachesLog, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const knownAttach = attaches.find((a) => a.terminal === "t-known");
    assert.deepEqual(knownAttach, { terminal: "t-known", cols: 156, rows: 46, observe: false, resumed: true });

    const coldAttaches = attaches.filter((a) => a.terminal === "t-cold");
    assert.equal(coldAttaches.length, 2, "cold input probes once with observe:true before observe:false attach");
    assert.equal(coldAttaches[0]!.observe, true);
    assert.equal(coldAttaches[0]!.history, 0);
    assert.deepEqual(coldAttaches[1], { terminal: "t-cold", cols: 172, rows: 51, observe: false, resumed: true });

    const closedChannels = readFileSync(closedLog, "utf8").trim().split("\n").filter(Boolean);
    assert.ok(closedChannels.length >= 1, "read-only size probe channel must be closed immediately");
  } finally {
    hc.stop();
  }
});

test("vt Screen.resize preserves bottom cursor rows by pushing top rows to scrollback and clears split wide-char halves", () => {
  // 1. Main screen vertical shrink when cursor is below nextRows pushes top rows to scrollback & shifts cursor/saved up.
  const s = new Screen(20, 6, 3);
  s.write("row-0\r\nrow-1\r\nrow-2\r\nrow-3\r\nrow-4\r\nPROMPT>");
  assert.equal(s.cursor.y, 5);
  // Save cursor at row 4, col 2 then return to row 5.
  s.write("\x1b[5;3H\x1b7\x1b[6;8H");
  assert.equal(s.cursor.y, 5);

  s.resize(20, 3);
  assert.equal(s.rows, 3);
  assert.equal(s.cursor.y, 2, "cursor shifts up by drop=3 to stay on bottom row");
  assert.deepEqual(s.toText(0).split("\n"), ["row-3", "row-4", "PROMPT>"], "bottom prompt rows survive shrink");
  assert.deepEqual(
    s.toText(10).split("\n"),
    ["row-0", "row-1", "row-2", "row-3", "row-4", "PROMPT>"],
    "top 3 dropped rows moved into scrollback respecting maxScrollback",
  );
  // Restore saved cursor (was y=4, shifted by -3 => y=1).
  s.write("\x1b8");
  assert.equal(s.cursor.y, 1, "saved cursor y also shifts upward by drop");

  // 2. Respects maxScrollback cap on large shrink.
  const capped = new Screen(20, 6, 2);
  capped.write("L0\r\nL1\r\nL2\r\nL3\r\nL4\r\nL5");
  capped.resize(20, 2); // drop=4, maxScrollback=2 => keeps L2, L3 in scrollback and L4, L5 on screen
  assert.deepEqual(capped.toText(10).split("\n"), ["L2", "L3", "L4", "L5"]);

  // 3. Alt screen vertical shrink does NOT push rows to main scrollback.
  const alt = new Screen(20, 5, 20);
  alt.write("main-line\x1b[?1049hA0\r\nA1\r\nA2\r\nA3\r\nA4");
  const sbBefore = alt.scrollback.length;
  alt.resize(20, 2);
  assert.equal(alt.scrollback.length, sbBefore, "alt screen shrink must never pollute main scrollback");

  // 4. Horizontal shrink cutting through a wide CJK glyph clears the orphaned left half to BLANK.
  const wide = new Screen(10, 2, 10);
  wide.write("ab中文cd"); // cols: 0='a', 1='b', 2='中', 3='', 4='文', 5='', 6='c', 7='d'
  wide.resize(3, 2); // cuts between col 2 ('中') and col 3 ('')
  assert.equal(wide.toText(0), "ab", "orphaned wide glyph at column nextCols-1 is cleared to BLANK");
});
