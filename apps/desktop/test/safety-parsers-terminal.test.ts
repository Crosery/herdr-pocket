/**
 * L2 Hermetic Safety-Net Suite: Terminal Protocols, Parsers, Input & Scroll State Machines.
 *
 * Covers: kittyProtocol, terminalLinks, terminalSearch, terminalCommandExtract,
 * terminalChat, terminalScroll, terminalIme, termKeys, and mobile/termpad.
 */
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { describe, test } from "node:test";
import type { KittyBufferCellSample } from "../src/lib/kittyProtocol.ts";
import type {
  TerminalBufferCellLike,
  TerminalBufferLike,
  TerminalBufferLineLike,
} from "../src/lib/terminalLinks.ts";

// Allow running in bare worktrees without node_modules while deferring to real react when installed.
registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === "ERR_MODULE_NOT_FOUND" && specifier === "react") {
        return { url: "herdr-test-stub:react", shortCircuit: true };
      }
      throw err;
    }
  },
  load(url, context, nextLoad) {
    if (url === "herdr-test-stub:react") {
      return {
        format: "module",
        shortCircuit: true,
        source: [
          "export function useSyncExternalStore(_sub, getSnap) { return getSnap(); }",
          "export function useState(init) { return [typeof init === 'function' ? init() : init, () => {}]; }",
          "export function useEffect() {}",
          "export function useRef(init) { return { current: init }; }",
          "export function useCallback(fn) { return fn; }",
          "export function useMemo(fn) { return fn(); }",
          "export default { useSyncExternalStore, useState, useEffect, useRef, useCallback, useMemo };",
        ].join("\n"),
      };
    }
    return nextLoad(url, context);
  },
});

const {
  KITTY_PLACEHOLDER_DIACRITICS,
  KITTY_SENTINEL_PREFIX,
  KittyApcSplitter,
  KittyKeyboardState,
  KittyUnicodePlaceholderRewriter,
  clearKittyVirtualPlacementsForScreen,
  collectVirtualSpriteBlocks,
  decodeKittySentinel,
  deleteKittyVirtualPlacements,
  encodeKittyKey,
  encodeKittySentinel,
  encodeRgbaBmpV4,
  hasOpenSyncOutput,
  lookupKittyVirtualPlacement,
  parseKittyGfxCommand,
  parseOsc66,
  parsePngDimensions,
  parsePocketMemPayload,
  pocketTermImageUrl,
  registerKittyVirtualPlacement,
  shellQuotePath,
  shouldCreateCursorPlacement,
  terminalTextColumns,
} = await import("../src/lib/kittyProtocol.ts");
const {
  findLinkAtCell,
  findTerminalLinksForBufferLine,
  findWordSelectionAtCell,
  readLogicalLineText,
  resolveBareTerminalFileLink,
} = await import("../src/lib/terminalLinks.ts");
const { searchTerminalBuffer } = await import("../src/lib/terminalSearch.ts");
const {
  extractPromptCommandFromXterm,
  feedLocalCommandLineBuffer,
} = await import("../src/lib/terminalCommandExtract.ts");
const {
  matchShellPromptLine,
  normalizeShellCommand,
  parseTerminalChatTranscript,
  shellTurnMatchesCommand,
  stripTermAnsi,
} = await import("../src/lib/terminalChat.ts");
const {
  computeVerticalCenterMarginPx,
  createTerminalWheelController,
  isTerminalMouseReport,
  measureTerminalCellCss,
  reconcileTerminalBottomSticky,
  resolveLiveResizeContentWidth,
} = await import("../src/lib/terminalScroll.ts");
const {
  chunkTerminalInputPayload,
  clampCompositionOverlayLayout,
  isImeKeyEvent,
} = await import("../src/lib/terminalIme.ts");
const { termKeyAction, terminalOwnsCtrlK } = await import("../src/lib/termKeys.ts");
const { PAD_PAGES, PAD_SEQ, padChar, padSpecial } = await import("../src/mobile/termpad.ts");

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Builds a realistic mock xterm buffer with explicit wide-char cells and wrapped rows. */
function makeMockBuffer(rows: Array<{ text: string; isWrapped?: boolean }>): TerminalBufferLike {
  const lines: TerminalBufferLineLike[] = rows.map((row) => {
    const cells: Array<{ ch: string; width: number }> = [];
    for (const ch of row.text) {
      const cp = ch.codePointAt(0)!;
      const isWide =
        (cp >= 0x4e00 && cp <= 0x9fff) ||
        (cp >= 0x3000 && cp <= 0x303f) ||
        (cp >= 0xff00 && cp <= 0xffef);
      cells.push({ ch, width: isWide ? 2 : 1 });
      if (isWide) cells.push({ ch: "", width: 0 });
    }
    return {
      isWrapped: Boolean(row.isWrapped),
      length: cells.length,
      getCell(x: number, _cell?: TerminalBufferCellLike): TerminalBufferCellLike | undefined {
        const entry = cells[x];
        if (!entry) return undefined;
        return {
          getChars: () => entry.ch,
          getWidth: () => entry.width,
        };
      },
      translateToString(trimRight?: boolean): string {
        return trimRight ? row.text.trimEnd() : row.text;
      },
    };
  });

  return {
    length: lines.length,
    getLine: (y: number) => lines[y],
    getNullCell: () => ({ getChars: () => "", getWidth: () => 0 }),
  };
}

describe("kittyProtocol: APC splitting, sentinels, virtual placements, OSC66 & CSI u", () => {
  test("KittyApcSplitter splits ESC_G and C1 0x9fG identically across every 1-byte cut point", () => {
    const samples = [
      "hello \x1b_Ga=t,f=100,i=7;AAAA\x1b\\ world",
      "pre\x1b_Ga=p,i=7,c=2,r=1;\x07mid\x9fGa=d,d=a;\x9cpost",
      "\x1b[31mred\x1b[0m\x1b_Gi=1;Zg==\x1b\\end",
    ];

    for (const full of samples) {
      const baseline = new KittyApcSplitter().push(full);
      for (let cut = 1; cut < full.length; cut += 1) {
        const splitter = new KittyApcSplitter();
        const segs = [...splitter.push(full.slice(0, cut)), ...splitter.push(full.slice(cut))];
        // Merge adjacent vt segments for canonical comparison.
        const merge = (arr: typeof segs) => {
          const merged: typeof segs = [];
          for (const s of arr) {
            const last = merged[merged.length - 1];
            if (s.kind === "vt" && last?.kind === "vt") last.data += s.data;
            else merged.push({ ...s });
          }
          return merged;
        };
        assert.deepEqual(merge(segs), merge(baseline), `mismatch at cut=${cut} for sample`);
      }
    }
  });

  test("parseKittyGfxCommand parses actions, formats, dimensions, quiet/more/virtual flags and rejects garbage", () => {
    const cmd = parseKittyGfxCommand("a=T,f=32,s=100,v=50,i=42,p=3,c=10,r=5,m=1,q=2,U=1,t=f,o=z,z=-1;aGVsbG8=");
    assert.equal(cmd.action, "T");
    assert.equal(cmd.format, 32);
    assert.equal(cmd.width, 100);
    assert.equal(cmd.height, 50);
    assert.equal(cmd.id, 42);
    assert.equal(cmd.placementId, 3);
    assert.equal(cmd.cols, 10);
    assert.equal(cmd.rows, 5);
    assert.equal(cmd.more, true);
    assert.equal(cmd.quiet, 2);
    assert.equal(cmd.unicodePlaceholder, true);
    assert.equal(cmd.medium, "f");
    assert.equal(cmd.compression, "z");
    assert.equal(cmd.zIndex, -1);
    assert.equal(cmd.payload, "aGVsbG8=");
    assert.equal(shouldCreateCursorPlacement(cmd), false);
    assert.equal(shouldCreateCursorPlacement({ action: "T", unicodePlaceholder: false }), true);
    assert.equal(shouldCreateCursorPlacement({ action: "t", unicodePlaceholder: false }), false);

    // Defaults when control block is empty or malformed.
    const empty = parseKittyGfxCommand("");
    assert.equal(empty.action, "t");
    assert.equal(empty.format, 100);
    assert.equal(empty.medium, "d");
    assert.equal(empty.payload, "");
  });

  test("encodeKittySentinel / decodeKittySentinel seeded PBT roundtrip & corruption rejection", () => {
    const rng = mulberry32(0x5a17beef);
    const maxIdx = KITTY_PLACEHOLDER_DIACRITICS.length - 1;

    // Boundary triples: undefined, 0, maxIdx, and clamped overflow.
    for (const meta of [
      {},
      { row: 0, col: 0, idMsb: 0 },
      { row: maxIdx, col: maxIdx, idMsb: maxIdx },
      { row: 5, col: undefined, idMsb: 12 },
    ]) {
      const encoded = encodeKittySentinel(meta);
      assert.ok(encoded.startsWith(KITTY_SENTINEL_PREFIX));
      assert.equal(terminalTextColumns(encoded), 1);
      assert.deepEqual(decodeKittySentinel(encoded), {
        row: meta.row,
        col: meta.col,
        idMsb: meta.idMsb,
      });
    }

    for (let i = 0; i < 100; i += 1) {
      const row = rng() < 0.2 ? undefined : Math.floor(rng() * (maxIdx + 1));
      const col = rng() < 0.2 ? undefined : Math.floor(rng() * (maxIdx + 1));
      const idMsb = rng() < 0.2 ? undefined : Math.floor(rng() * (maxIdx + 1));
      const decoded = decodeKittySentinel(encodeKittySentinel({ row, col, idMsb }));
      assert.deepEqual(decoded, { row, col, idMsb });
    }

    // Corrupt / truncated sentinels rejected cleanly.
    assert.equal(decodeKittySentinel("plain"), null);
    assert.equal(decodeKittySentinel(KITTY_SENTINEL_PREFIX + "short"), null);
    assert.equal(decodeKittySentinel(KITTY_SENTINEL_PREFIX + "x".repeat(27)), null);
  });

  test("KittyUnicodePlaceholderRewriter handles UTF-16 surrogate split & combining diacritics across chunk boundaries", () => {
    const placeholder = String.fromCodePoint(
      0x10eeee,
      KITTY_PLACEHOLDER_DIACRITICS[2]!,
      KITTY_PLACEHOLDER_DIACRITICS[4]!,
      KITTY_PLACEHOLDER_DIACRITICS[1]!,
    );
    const stream = `AB${placeholder}CD`;
    const expected = `AB${encodeKittySentinel({ row: 2, col: 4, idMsb: 1 })}CD`;

    // Cut at every single UTF-16 code-unit boundary (including right between high & low surrogate!).
    for (let cut = 1; cut < stream.length; cut += 1) {
      const rw = new KittyUnicodePlaceholderRewriter();
      const actual = rw.push(stream.slice(0, cut)) + rw.push(stream.slice(cut)) + rw.flush();
      assert.equal(actual, expected, `failed at UTF-16 cut=${cut}`);
    }
  });

  test("virtual placement registry & collectVirtualSpriteBlocks merge contiguous sprite cells", () => {
    const registry = new Map();
    registerKittyVirtualPlacement(registry, 10, 2, 4, 3, -1, false);
    assert.deepEqual(lookupKittyVirtualPlacement(registry, 10, 2, false), {
      cols: 4,
      rows: 3,
      zIndex: -1,
      alt: false,
    });
    assert.equal(lookupKittyVirtualPlacement(registry, 10, 2, true), undefined);

    // Build a 2x2 grid of sentinel cells at screen rows 1..2, cols 5..6 using omitted-col inheritance.
    const grid = new Map<string, string>();
    grid.set("1,5", encodeKittySentinel({ row: 0, col: 0 }));
    grid.set("1,6", encodeKittySentinel({})); // inherits row=0, col=1
    grid.set("2,5", encodeKittySentinel({ row: 1, col: 0 }));
    grid.set("2,6", encodeKittySentinel({})); // inherits row=1, col=1

    const blocks = collectVirtualSpriteBlocks(0, 4, 10, (absY, x, out) => {
      const chars = grid.get(`${absY},${x}`);
      if (!chars) return false;
      out.chars = chars;
      out.width = 1;
      out.fgMode = "rgb";
      out.fgColor = 10;
      out.placementId = 2;
      return true;
    });
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0]!.imageId, 10);
    assert.equal(blocks[0]!.placementId, 2);
    assert.equal(blocks[0]!.startAbsY, 1);
    assert.equal(blocks[0]!.startX, 5);
    assert.equal(blocks[0]!.rows, 2);
    assert.equal(blocks[0]!.cols, 2);

    // Delete specific placement vs clear entire screen.
    deleteKittyVirtualPlacements(registry, 10, 2, false);
    assert.equal(registry.has("10:2"), false);
    assert.equal(registry.has("10:0"), true);
    clearKittyVirtualPlacementsForScreen(registry, false);
    assert.equal(registry.size, 0);
  });

  test("parseOsc66, terminalTextColumns, KittyKeyboardState, encodeKittyKey, PNG/BMP/Mem helpers", () => {
    // terminalTextColumns: ASCII=1, CJK/Emoji=2, combining/zero-width=0, sentinel=1.
    assert.equal(terminalTextColumns("abc"), 3);
    assert.equal(terminalTextColumns("中文"), 4);
    assert.equal(terminalTextColumns("a\u200B\u0301b"), 2);
    assert.equal(terminalTextColumns("🚀"), 2);

    // parseOsc66
    assert.equal(parseOsc66("no-semicolon"), null);
    assert.equal(parseOsc66("s=2;"), null);
    assert.equal(parseOsc66(`s=2;${String.fromCodePoint(0x10eeee)}`), null);
    assert.equal(parseOsc66(`s=2;${encodeKittySentinel({ row: 0 })}`), null);
    const osc = parseOsc66("s=2:n=3:d=4:v=1:h=2;Hi");
    assert.ok(osc);
    assert.equal(osc.scale, 2);
    assert.equal(osc.ratio, 0.75);
    assert.equal(osc.verticalAlign, 1);
    assert.equal(osc.horizontalAlign, 2);
    assert.equal(osc.cellsWide, 4);

    // KittyKeyboardState: stack cap 32, alt-screen isolation, set modes 1/2/3.
    const kb = new KittyKeyboardState();
    for (let i = 1; i <= 40; i += 1) kb.push(false, i);
    assert.equal(kb.current(false), 40 & 0x1f);
    assert.equal(kb.current(true), 0);
    kb.pop(false, 32);
    assert.equal(kb.current(false), 0);
    kb.set(true, 0b00101, 1);
    assert.equal(kb.current(true), 0b00101);
    kb.set(true, 0b01010, 2); // OR
    assert.equal(kb.current(true), 0b01111);
    kb.set(true, 0b00101, 3); // AND NOT
    assert.equal(kb.current(true), 0b01010);
    kb.reset();
    assert.equal(kb.current(true), 0);

    // encodeKittyKey matrix
    const baseKey = { key: "Enter", ctrlKey: false, metaKey: false, altKey: false, shiftKey: true };
    assert.equal(encodeKittyKey(baseKey, 0, 0, true, false, false), "\x1b[13;2u");
    assert.equal(encodeKittyKey(baseKey, 0, 0, true, false, true), "\x1b\r");
    assert.equal(encodeKittyKey(baseKey, 0, 1, false, false, false), "\x1b[27;2;13~");
    assert.equal(encodeKittyKey(baseKey, 0, 0, false, true, false), "\x1b[13;28;13;1;16;1_\x1b[13;28;13;0;16;1_");
    assert.equal(
      encodeKittyKey({ key: "A", ctrlKey: true, metaKey: false, altKey: false, shiftKey: true }, 5, 0, true),
      "\x1b[97:65;6u",
    );
    assert.equal(
      encodeKittyKey({ key: "c", ctrlKey: false, metaKey: true, altKey: false, shiftKey: false }, 1, 0, true),
      null,
    );

    // shellQuotePath
    assert.equal(shellQuotePath("/tmp/simple_file-1.txt"), "/tmp/simple_file-1.txt");
    assert.equal(shellQuotePath("/tmp/it's a file.txt"), "'/tmp/it'\\''s a file.txt'");

    // parsePngDimensions
    const validPng = new Uint8Array(24);
    validPng.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    validPng.set([0x49, 0x48, 0x44, 0x52], 12);
    new DataView(validPng.buffer).setUint32(16, 320, false);
    new DataView(validPng.buffer).setUint32(20, 240, false);
    assert.deepEqual(parsePngDimensions(validPng), { width: 320, height: 240 });
    assert.equal(parsePngDimensions(validPng.subarray(0, 23)), null);
    new DataView(validPng.buffer).setUint32(16, 0, false);
    assert.equal(parsePngDimensions(validPng), null);

    // parsePocketMemPayload & pocketTermImageUrl
    assert.deepEqual(parsePocketMemPayload("pocket-mem:42/800x600"), { id: "42", width: 800, height: 600 });
    assert.equal(parsePocketMemPayload("pocket-mem:abc/800x600"), null);
    assert.equal(parsePocketMemPayload("pocket-mem:1/-5x10"), null);
    assert.equal(pocketTermImageUrl("42", true), "http://pocket-local.localhost/term-img/42");
    assert.equal(pocketTermImageUrl("42", false), "pocket-local://localhost/term-img/42");

    // encodeRgbaBmpV4 (24-bit RGB expands alpha=255; 32-bit preserves RGBA; invalid bounds return null)
    const bmp24 = encodeRgbaBmpV4(2, 1, new Uint8Array([10, 20, 30, 40, 50, 60]), 24);
    assert.ok(bmp24);
    assert.equal(bmp24.length, 122 + 8);
    assert.equal(bmp24[0], 0x42);
    assert.equal(bmp24[1], 0x4d);
    assert.deepEqual([...bmp24.subarray(122)], [10, 20, 30, 255, 40, 50, 60, 255]);
    assert.equal(encodeRgbaBmpV4(0, 1, new Uint8Array(4), 32), null);
    assert.equal(encodeRgbaBmpV4(2, 2, new Uint8Array(15), 32), null);

    // hasOpenSyncOutput
    assert.equal(hasOpenSyncOutput("plain"), false);
    assert.equal(hasOpenSyncOutput("\x1b[?2026hframe"), true);
    assert.equal(hasOpenSyncOutput("\x1b[?2026hframe\x1b[?2026l"), false);
    assert.equal(hasOpenSyncOutput("\x1b[?2026h1\x1b[?2026l\x1b[?2026h2"), true);
  });
});

describe("terminalLinks, terminalSearch, terminalCommandExtract & terminalChat", () => {
  test("terminalLinks detects wrapped URLs, strips trailing punct, preserves balanced parens & resolves bare filenames", () => {
    const buf = makeMockBuffer([
      { text: "See (https://pocket.example.com/docs/a(b)) and src/lib/alpha.ts:42." },
      { text: "wrapped: https://pocket.example.com/long/" },
      { text: "path/item.html?x=1", isWrapped: true },
      { text: "error in alpha.ts:99" },
    ]);

    const row1Links = findTerminalLinksForBufferLine(buf, 1);
    assert.equal(row1Links.some((l) => l.kind === "url" && l.text === "https://pocket.example.com/docs/a(b)"), true);
    assert.equal(row1Links.some((l) => l.kind === "file" && l.text === "src/lib/alpha.ts:42"), true);

    const wrappedHit = findLinkAtCell(buf, 2, 2);
    assert.ok(wrappedHit);
    assert.equal(wrappedHit.text, "https://pocket.example.com/long/path/item.html?x=1");
    assert.equal(readLogicalLineText(buf, 2), "wrapped: https://pocket.example.com/long/path/item.html?x=1");

    // Bare filename lookback resolves to earlier longer path preserving `:99`.
    assert.equal(resolveBareTerminalFileLink(buf, "alpha.ts:99", 3), "src/lib/alpha.ts:99");
    // Already-qualified or URL target stays untouched.
    assert.equal(resolveBareTerminalFileLink(buf, "/abs/alpha.ts:1", 3), "/abs/alpha.ts:1");

    // Double-click word selection respects CJK wide char spacer cells.
    const cjkBuf = makeMockBuffer([{ text: "hello 中文世界 world" }]);
    const sel = findWordSelectionAtCell(cjkBuf, 0, 7, 40); // spacer of 中 -> selects whole 中文世界
    assert.ok(sel);
    assert.equal(sel.col, 6);
    assert.equal(sel.length, 8);
  });

  test("searchTerminalBuffer handles wrapped paragraphs, ASCII case-insensitivity & wide chars", () => {
    const buf = makeMockBuffer([
      { text: "foo BAR " },
      { text: "bar_baz", isWrapped: true },
      { text: "中文Target行" },
      { text: "aaaa" },
    ]);

    assert.deepEqual(searchTerminalBuffer(buf, "", 20), []);
    const hits = searchTerminalBuffer(buf, "bar", 8);
    assert.equal(hits.length, 2);
    assert.deepEqual(hits[0], { row0: 0, col0: 4, length: 3 });
    assert.deepEqual(hits[1], { row0: 1, col0: 0, length: 3 });

    const cjkHits = searchTerminalBuffer(buf, "target", 20);
    assert.deepEqual(cjkHits, [{ row0: 2, col0: 4, length: 6 }]);

    // Non-overlapping advances: "aa" in "aaaa" matches twice at col 0 and col 2.
    assert.deepEqual(searchTerminalBuffer(buf, "aa", 20), [
      { row0: 3, col0: 0, length: 2 },
      { row0: 3, col0: 2, length: 2 },
    ]);
  });

  test("terminalCommandExtract handles editing controls, ANSI, 4096-char cap & OMZ/standard prompts", () => {
    const ref = { current: "" };
    // Typing, backspace, Ctrl+W word erase, Enter submission.
    assert.deepEqual(feedLocalCommandLineBuffer(ref, "git commix\x7ft -m bad\x17good\r"), ["git commit -m good"]);
    assert.equal(ref.current, "");
    // Ctrl+C cancels line without emitting; Ctrl+U clears line; CSI arrows stripped.
    assert.deepEqual(feedLocalCommandLineBuffer(ref, "rm -rf /\x03echo hi\x15\x1b[Aok\n"), ["ok"]);
    // 4096-char cap enforced deterministically.
    feedLocalCommandLineBuffer(ref, "x".repeat(5000));
    assert.equal(ref.current.length, 4096);

    const mockTerm = (rows: Array<{ text: string; isWrapped?: boolean }>, cursorY: number) => ({
      buffer: {
        active: {
          baseY: 0,
          cursorY,
          length: rows.length,
          getLine: (y: number) => {
            const r = rows[y];
            return r ? { isWrapped: Boolean(r.isWrapped), translateToString: () => r.text } : undefined;
          },
        },
      },
    });
    assert.equal(extractPromptCommandFromXterm(mockTerm([{ text: "➜  myproj git:(main) pnpm test" }], 0)), "pnpm test");
    assert.equal(extractPromptCommandFromXterm(mockTerm([{ text: "user@box ~/repo $ ls -la" }], 0)), "ls -la");
    assert.equal(extractPromptCommandFromXterm(mockTerm([{ text: "❯ " }], 0)), "");
    assert.equal(extractPromptCommandFromXterm(null), "");
  });

  test("terminalChat strips ANSI, parses prompt turns, trims empty output lines & matches commands", () => {
    assert.equal(stripTermAnsi("\x1b[32mOK\x1b[0m\x1b]0;title\x07\x1b_Gabc\x1b\\!\r\n"), "OK!\n");
    assert.deepEqual(matchShellPromptLine("dev@host ~/app % git status"), {
      prompt: "dev@host ~/app %",
      command: "git status",
    });
    assert.deepEqual(matchShellPromptLine("PS C:\\work> dir"), { prompt: "PS C:\\work>", command: "dir" });
    assert.equal(matchShellPromptLine("$ 12.34 price"), null);

    const parsed = parseTerminalChatTranscript(
      [
        "Welcome banner",
        "dev@host ~/app % echo hi",
        "",
        "progress...\rhi",
        "",
        "dev@host ~/app % true",
        "dev@host ~/app % ",
      ].join("\n"),
    );
    assert.deepEqual(parsed.preambleLines, ["Welcome banner"]);
    assert.equal(parsed.turns.length, 2);
    assert.equal(parsed.turns[0]!.command, "echo hi");
    assert.deepEqual(parsed.turns[0]!.outputLines, ["hi"]);
    assert.equal(parsed.turns[0]!.hasNextPrompt, true);
    assert.equal(parsed.turns[0]!.completedEmpty, false);
    assert.equal(parsed.turns[1]!.completedEmpty, true);
    assert.equal(parsed.currentPrompt, "dev@host ~/app %");

    assert.equal(normalizeShellCommand("  git   status \t "), "git status");
    assert.equal(shellTurnMatchesCommand(parsed.turns[0]!, "echo   hi"), true);
    assert.equal(shellTurnMatchesCommand(parsed.turns[0]!, "ls"), false);
  });
});

describe("terminalScroll, terminalIme, termKeys & mobile/termpad", () => {
  test("reconcileTerminalBottomSticky preserves bottom pin on passive reflow and honors explicit scroll-up", () => {
    // Alt buffer always stays pinned.
    assert.deepEqual(
      reconcileTerminalBottomSticky({
        prev: { wasAtBottom: false, savedOffsetFromBottom: 10 },
        isAltBuffer: true,
        baseY: 0,
        viewportY: 0,
        hasUserScrollUpIntent: true,
        hasUserScrollAdjustIntent: true,
      }),
      { wasAtBottom: true, savedOffsetFromBottom: 0, shouldSnapToBottom: false },
    );

    // Passive reflow drift from bottom while wasAtBottom=true -> snaps back to bottom!
    assert.deepEqual(
      reconcileTerminalBottomSticky({
        prev: { wasAtBottom: true, savedOffsetFromBottom: 0 },
        isAltBuffer: false,
        baseY: 50,
        viewportY: 42,
        hasUserScrollUpIntent: false,
        hasUserScrollAdjustIntent: false,
      }),
      { wasAtBottom: true, savedOffsetFromBottom: 0, shouldSnapToBottom: true },
    );

    // Explicit user scroll up even by 1 line detaches sticky pin.
    assert.deepEqual(
      reconcileTerminalBottomSticky({
        prev: { wasAtBottom: true, savedOffsetFromBottom: 0 },
        isAltBuffer: false,
        baseY: 50,
        viewportY: 49,
        hasUserScrollUpIntent: true,
        hasUserScrollAdjustIntent: true,
      }),
      { wasAtBottom: false, savedOffsetFromBottom: 1, shouldSnapToBottom: false },
    );

    // Hidden-tab clamp (viewportY===0 while previously deep in scrollback) preserves saved offset.
    assert.deepEqual(
      reconcileTerminalBottomSticky({
        prev: { wasAtBottom: false, savedOffsetFromBottom: 12 },
        isAltBuffer: false,
        baseY: 100,
        viewportY: 0,
        hasUserScrollUpIntent: false,
        hasUserScrollAdjustIntent: false,
      }),
      { wasAtBottom: false, savedOffsetFromBottom: 12, shouldSnapToBottom: false },
    );
  });

  test("terminalScroll mouse reports, wheel controller, cell metrics, vertical centering & resize width", () => {
    assert.equal(isTerminalMouseReport("\x1b[<64;10;5M"), true);
    assert.equal(isTerminalMouseReport("\x1b[M !#"), true);
    assert.equal(isTerminalMouseReport("\x1b[A"), false);

    // Wheel controller: alt-screen accumulator batches sub-threshold deltas, resets on reversal/idle.
    let fakeNow = 1_000;
    const wc = createTerminalWheelController({ now: () => fakeNow });
    assert.equal(wc.consumeAltWheelTicks({ deltaY: 10, deltaMode: 0 }, 16), 0);
    assert.equal(wc.consumeAltWheelTicks({ deltaY: 18, deltaMode: 0 }, 16), 1);
    // Reversing direction clears positive remainder cleanly.
    assert.equal(wc.consumeAltWheelTicks({ deltaY: -30, deltaMode: 0 }, 16), -1);
    // Ctrl+wheel (pinch zoom) ignored.
    assert.equal(wc.consumeAltWheelTicks({ deltaY: 100, deltaMode: 0, ctrlKey: true }, 16), 0);
    wc.dispose();

    // Cell CSS measurement prefers authoritative RenderService dimensions.
    assert.deepEqual(
      measureTerminalCellCss(null, {
        cols: 80,
        rows: 24,
        options: { fontSize: 14, lineHeight: 1.2 },
        _core: { _renderService: { dimensions: { css: { cell: { width: 8.5, height: 17 } } } } },
      } as never),
      [8.5, 17],
    );

    // Vertical centering applies ONLY for sub-row slack (1 < spare < cellHeight).
    assert.equal(computeVerticalCenterMarginPx(408, 400, 20, 20), 4);
    assert.equal(computeVerticalCenterMarginPx(401, 400, 20, 20), 0); // spare <= 1
    assert.equal(computeVerticalCenterMarginPx(440, 400, 20, 20), 0); // spare >= cellHeight (no huge jump)

    // Live resize width subtracts scrollbar gutter iff scrollback > 0.
    assert.equal(resolveLiveResizeContentWidth(800, { options: { scrollback: 0 } }), 800);
    assert.equal(resolveLiveResizeContentWidth(800, { options: { scrollback: 1000 } }), 786);
    assert.equal(resolveLiveResizeContentWidth(800, { options: { scrollback: 1000, overviewRuler: { width: 10 } } }), 790);
    assert.equal(resolveLiveResizeContentWidth(0, { options: { scrollback: 1000 } }), 0);
  });

  test("terminalIme guards IME keys, clamps overlay inside screen bounds, and chunks UTF-8 safely", () => {
    assert.equal(isImeKeyEvent({ isComposing: true }), true);
    assert.equal(isImeKeyEvent({ keyCode: 229 }), true);
    assert.equal(isImeKeyEvent({ key: "Process" }), true);
    assert.equal(isImeKeyEvent({ key: "Dead" }), true);
    assert.equal(isImeKeyEvent({ key: "a", keyCode: 65, isComposing: false }), false);

    // Inline overlay near right edge wraps to next row; near bottom edge flips above cursor.
    const wrapped = clampCompositionOverlayLayout({
      cursorLeft: 350,
      cursorTop: 100,
      cellHeight: 18,
      screenWidth: 400,
      screenHeight: 300,
      naturalWidth: 120,
      naturalHeight: 18,
    });
    assert.equal(wrapped.left, 2);
    assert.equal(wrapped.top, 118);
    assert.equal(wrapped.maxWidth, 396);

    const flipped = clampCompositionOverlayLayout({
      cursorLeft: 20,
      cursorTop: 290,
      cellHeight: 18,
      screenWidth: 400,
      screenHeight: 300,
      naturalWidth: 80,
      naturalHeight: 24,
    });
    assert.ok(flipped.top + 24 <= 298);

    // chunkTerminalInputPayload: bracketed paste wrapping, control-char exclusion, UTF-8 byte cap.
    assert.deepEqual(chunkTerminalInputPayload("", true), []);
    assert.deepEqual(chunkTerminalInputPayload("hello world", true), ["\x1b[200~hello world\x1b[201~"]);
    assert.deepEqual(chunkTerminalInputPayload("hi", true), ["hi"]); // < 6 bytes -> no bracket
    assert.deepEqual(chunkTerminalInputPayload("\x1b[A123456", true), ["\x1b[A123456"]); // ESC -> no bracket

    const enc = new TextEncoder();
    const bigCjk = "中文语音输入测试🚀".repeat(50);
    const chunks = chunkTerminalInputPayload(bigCjk, true, 128);
    assert.equal(chunks.join(""), `\x1b[200~${bigCjk}\x1b[201~`);
    for (const c of chunks) {
      assert.ok(enc.encode(c).byteLength <= 128);
    }
  });

  test("termKeys & mobile/termpad map platform copy/paste, AltGr, Ctrl+K ownership and touch modifiers", () => {
    const base = { key: "c", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false };
    // macOS sends ^C even with selection; Windows/Linux native-copies when selection exists.
    assert.deepEqual(termKeyAction(base, true, true), { kind: "send", data: "\x03" });
    assert.deepEqual(termKeyAction(base, false, true), { kind: "native-copy" });
    assert.deepEqual(termKeyAction(base, false, false), { kind: "send", data: "\x03" });
    assert.deepEqual(termKeyAction({ ...base, shiftKey: true }, false, true), { kind: "copy" });
    assert.deepEqual(termKeyAction({ ...base, shiftKey: true }, false, false), { kind: "none" });
    assert.deepEqual(termKeyAction({ ...base, key: "v" }, false, false), { kind: "paste" });
    // AltGr on Windows produces typed char.
    assert.deepEqual(
      termKeyAction({ key: "@", ctrlKey: true, altKey: true, metaKey: false, shiftKey: false }, false, false),
      { kind: "send", data: "@" },
    );
    // macOS Cmd shortcuts pass to app.
    assert.deepEqual(
      termKeyAction({ key: "k", ctrlKey: false, altKey: false, metaKey: true, shiftKey: false }, true, false),
      { kind: "pass" },
    );
    assert.equal(terminalOwnsCtrlK(null), false);
    assert.equal(terminalOwnsCtrlK({ closest: (sel: string) => sel.includes(".xterm") } as unknown as EventTarget), true);

    // mobile/termpad
    assert.equal(padSpecial("tab", { shift: true }), "\x1b[Z");
    assert.equal(padSpecial("enter", { shift: true }), "\x1b[27;2;13~");
    assert.equal(padSpecial("up", { ctrl: true }), "\x1b[1;5A");
    assert.equal(padSpecial("down", { shift: true }), "\x1b[1;2B");
    assert.equal(padSpecial("esc", {}), PAD_SEQ.esc);
    assert.equal(padChar("c", { ctrl: true }), "\x03");
    assert.equal(padChar(" ", { ctrl: true }), "\x00");
    assert.equal(padChar("?", { ctrl: true }), "\x7f");
    assert.equal(padChar("a", { shift: true }), "A");
    assert.ok(PAD_PAGES.letters.length === 5 && PAD_PAGES.symbols.length === 5);
  });
});
