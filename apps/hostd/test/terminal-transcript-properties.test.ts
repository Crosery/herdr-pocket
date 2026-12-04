import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { seeded } from "../../../tests/_seed.ts";
import { hydrateAntigravityEvents, hydrateAntigravityEventsAsync } from "../src/uniflo.ts";
import { Screen } from "../src/vt.ts";
import type { ConvEvent } from "@herdr-pocket/protocol";

test("cold sync and async transcript indexes agree with a whole-file JSON oracle despite non-step lines", async () => {
  const pick = seeded(810),
    root = mkdtempSync(join(tmpdir(), "pocket-index-"));
  try {
    const lines: string[] = [];
    const events: Array<ConvEvent & Record<string, unknown>> = [];
    for (let i = 0; i < 350; i++) {
      for (let j = pick(6); j > 0; j--) lines.push(JSON.stringify({ note: "x".repeat(pick(140)) }));
      const content = `begin ${pick(10000)} end`;
      lines.push(JSON.stringify({ step_index: i, content }));
      events.push({
        id: `s${i}:a`,
        session: "antigravity:example",
        ts: i,
        kind: "assistant_message",
        text: "begin\n<truncated 4 bytes>\nend",
      });
    }
    const expected = lines
      .map((l) => JSON.parse(l))
      .filter((l) => l.step_index !== undefined)
      .map((l) => l.content);
    for (const [i, hydrate] of [hydrateAntigravityEvents, hydrateAntigravityEventsAsync].entries()) {
      const dir = join(root, String(i));
      mkdirSync(dir);
      const compact = join(dir, "transcript.jsonl");
      writeFileSync(compact, "");
      writeFileSync(join(dir, "transcript_full.jsonl"), lines.join("\n"));
      assert.deepEqual(
        (await hydrate("antigravity:example", events, compact, root)).map((e) => e.text),
        expected
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("VT cursor, history and painted rows survive arbitrary byte boundaries, bottom scrolls and resizes", () => {
  const pick = seeded(999),
    all = new Screen(16, 8, 30),
    chunked = new Screen(16, 8, 30),
    encoder = new TextEncoder(),
    decoder = new TextDecoder();
  const atoms = [
    "漢",
    "😀",
    "\u0301",
    "word",
    "\r\n",
    "\x1b[2S",
    "\x1b[2T",
    "\x1b[2J",
    "\x1b[1;8H",
    "\x1b7",
    "\x1b8",
    "\x1b[?1049h",
    "\x1b[?1049l",
    "\x1b[31m",
    "\x1b[0m",
  ];
  for (let i = 0; i < 1500; i++) {
    if (pick(6) === 0) {
      const w = 1 + pick(30),
        h = 1 + pick(12);
      all.resize(w, h);
      chunked.resize(w, h);
    }
    const s = atoms[pick(atoms.length)]!;
    all.write(s);
    const bytes = encoder.encode(s);
    for (let at = 0; at < bytes.length; ) {
      const end = at + 1 + pick(4);
      chunked.write(decoder.decode(bytes.subarray(at, end), { stream: true }));
      at = end;
    }
    assert.deepEqual(chunked.cursor, all.cursor, `step ${i}`);
    assert.deepEqual(chunked.ansiLines(30), all.ansiLines(30));
    assert.ok(
      chunked.cursorX >= 0 &&
        chunked.cursorX < chunked.cols &&
        chunked.cursorY >= 0 &&
        chunked.cursorY < chunked.rows
    );
    assert.ok(chunked.scrollback.length <= 30);
  }
});

test("a popup never owns its parent browser space, irrespective of enumeration order", async () => {
  const { pickOwnCefTab } = await import("../src/portal/cdpBrowser.ts");
  const pick = seeded(638);
  for (let i = 0; i < 500; i++) {
    const spaceId = `space-${i}`,
      owner = { spaceId, tabId: spaceId },
      alternate = { spaceId, tabId: `alternate-${i}` };
    const tabs: Array<{ spaceId: string; tabId: string; openerTabId?: string }> = Array.from(
      { length: pick(16) },
      (_, j) => ({ spaceId, tabId: `popup-${j}`, openerTabId: spaceId })
    );
    assert.equal(pickOwnCefTab(tabs, spaceId), null);
    tabs.splice(pick(tabs.length + 1), 0, alternate);
    assert.equal(pickOwnCefTab(tabs, spaceId), alternate);
    tabs.splice(pick(tabs.length + 1), 0, owner);
    assert.equal(pickOwnCefTab(tabs, spaceId), owner);
  }
});
