import assert from "node:assert/strict";
import { createCipheriv } from "node:crypto";
import { performance } from "node:perf_hooks";
import { describe, test } from "node:test";
import {
  DIRECT_FROM_HOST,
  DIRECT_FROM_PHONE,
  DirectCipher,
  compareConvEvents,
  jsChaCha20Poly1305,
  parseModelSwitchText,
  parseTerminalChoices,
  terminalScreenShowsInteractivePrompt,
  utf8Decode,
  utf8Encode,
  type ConvEvent,
} from "../src/index.ts";

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.replace(/\s+/g, "");
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function nodeSealEmptyAad(key: Uint8Array, nonce: Uint8Array, plain: Uint8Array): Uint8Array {
  const cipher = createCipheriv("chacha20-poly1305", key, nonce, { authTagLength: 16 });
  const c1 = cipher.update(plain);
  const c2 = cipher.final();
  const tag = cipher.getAuthTag();
  return Uint8Array.from(Buffer.concat([c1, c2, tag]));
}

describe("perf & correctness: allocation-free jsChaCha20Poly1305 (RFC 8439)", () => {
  test("matches RFC 8439 empty-AAD test vector and OpenSSL bit-for-bit across all edge lengths & unaligned offsets", () => {
    // RFC 8439 Section 2.8.2 key, nonce, and plaintext (with empty AAD as specified by DirectAead).
    const rfcKey = hexToBytes("808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f");
    const rfcNonce = hexToBytes("070000004041424344454647");
    const rfcPlain = utf8Encode(
      "Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it.",
    );
    const expectedRfcCt = hexToBytes(
      "d31a8d34648e60db7b86afbc53ef7ec2a4aded51296e08fea9e2b5a736ee62d6" +
      "3dbea45e8ca9671282fafb69da92728b1a71de0a9e060b2905d6a5b67ecd3b36" +
      "92ddbd7f2d778b8c9803aee328091b58fab324e4fad675945585808b4831d7bc" +
      "3ff4def08e4b7a9de576d26586cec64b6116",
    );

    const sealedRfc = jsChaCha20Poly1305.seal(rfcKey, rfcNonce, rfcPlain);
    const refRfc = nodeSealEmptyAad(rfcKey, rfcNonce, rfcPlain);
    assert.deepEqual(sealedRfc.subarray(0, rfcPlain.length), expectedRfcCt, "ciphertext must match RFC 8439 Section 2.8.2");
    assert.deepEqual(sealedRfc, refRfc, "ciphertext + Poly1305 tag must match OpenSSL bit-for-bit");
    assert.deepEqual(jsChaCha20Poly1305.open(rfcKey, rfcNonce, sealedRfc), rfcPlain);

    // Exhaustive edge lengths (aligned and unaligned byteOffset = 0, 1, 2, 3)
    const lengths = [0, 1, 2, 15, 16, 17, 31, 32, 33, 47, 48, 49, 63, 64, 65, 127, 128, 129, 255, 256, 257, 1025, 192 * 1024];
    for (const len of lengths) {
      const key = new Uint8Array(32);
      const nonce = new Uint8Array(12);
      for (let i = 0; i < 32; i += 1) key[i] = (len + i * 7) & 0xff;
      for (let i = 0; i < 12; i += 1) nonce[i] = (len * 3 + i * 11) & 0xff;

      const backing = new Uint8Array(len + 3);
      for (let i = 0; i < backing.length; i += 1) backing[i] = (i * 19 + len) & 0xff;
      const offset = len % 4;
      const plain = backing.subarray(offset, offset + len);

      const sealed = jsChaCha20Poly1305.seal(key, nonce, plain);
      const ref = nodeSealEmptyAad(key, nonce, plain);
      assert.deepEqual(sealed, ref, `seal mismatch at len=${len}, byteOffset=${offset}`);

      // Open from an unaligned subarray as well
      const unalignedBuf = new Uint8Array(sealed.length + 3);
      unalignedBuf.set(sealed, 1);
      const opened = jsChaCha20Poly1305.open(key, nonce, unalignedBuf.subarray(1, 1 + sealed.length));
      assert.deepEqual(opened, plain, `open mismatch at len=${len}`);

      // Single-bit tag tamper must fail open
      const tampered = sealed.slice();
      tampered[tampered.length - 1]! ^= 0x01;
      assert.equal(jsChaCha20Poly1305.open(key, nonce, tampered), null);
    }

    // DirectCipher stateful frame exchange
    const sharedKey = new Uint8Array(32).fill(0xab);
    const phone = new DirectCipher(jsChaCha20Poly1305, sharedKey, DIRECT_FROM_PHONE);
    const host = new DirectCipher(jsChaCha20Poly1305, sharedKey, DIRECT_FROM_HOST);
    for (const msg of ["", "hello", "中文帧 🚀 ".repeat(50)]) {
      const wire = phone.seal(msg);
      assert.equal(host.open(wire), msg);
    }
  });

  test("speed gate: 60 x 192KB seal + open completes well under 90ms", () => {
    const key = new Uint8Array(32).fill(0x21);
    const nonce = new Uint8Array(12).fill(0x09);
    const plain = new Uint8Array(192 * 1024);
    for (let i = 0; i < plain.length; i += 1) plain[i] = (i * 13) & 0xff;

    // Warmup
    for (let i = 0; i < 4; i += 1) {
      const s = jsChaCha20Poly1305.seal(key, nonce, plain);
      jsChaCha20Poly1305.open(key, nonce, s);
    }

    const frames: Uint8Array[] = [];
    const t0 = performance.now();
    for (let i = 0; i < 60; i += 1) {
      frames.push(jsChaCha20Poly1305.seal(key, nonce, plain));
    }
    for (let i = 0; i < 60; i += 1) {
      const opened = jsChaCha20Poly1305.open(key, nonce, frames[i]!);
      assert.ok(opened && opened.length === plain.length);
    }
    const elapsedMs = performance.now() - t0;
    assert.ok(elapsedMs < 90, `expected 60x192KB seal+open < 90ms, got ${elapsedMs.toFixed(2)}ms`);
  });
});

describe("perf & correctness: cached UTF-8 codecs & hot parsers (compareConvEvents, parseModelSwitchText, askQuestion)", () => {
  test("cached utf8Encode/utf8Decode roundtrips and fallback validates invalid/truncated UTF-8", () => {
    const sample = "Herdr Pocket 实时流 🚀 12345 ".repeat(20);
    for (let i = 0; i < 1000; i += 1) {
      assert.equal(utf8Decode(utf8Encode(sample)), sample);
    }

    const g = globalThis as unknown as { TextDecoder?: unknown };
    const saved = g.TextDecoder;
    g.TextDecoder = undefined;
    try {
      assert.equal(utf8Decode(utf8Encode(sample)), sample);
      assert.equal(utf8Decode(new Uint8Array([0x80, 0xc0, 0xc1, 0xff])), "\uFFFD\uFFFD\uFFFD\uFFFD");
      assert.equal(utf8Decode(new Uint8Array([0xe0, 0x80, 0x80])), "\uFFFD\uFFFD\uFFFD"); // overlong 3-byte
      assert.equal(utf8Decode(new Uint8Array([0xf0, 0x80, 0x80, 0x80])), "\uFFFD\uFFFD\uFFFD\uFFFD"); // overlong 4-byte
      assert.equal(utf8Decode(new Uint8Array([0xf4, 0x90, 0x80, 0x80])), "\uFFFD\uFFFD\uFFFD\uFFFD"); // > U+10FFFF
    } finally {
      g.TextDecoder = saved;
    }
  });

  test("compareConvEvents preserves exact ordering across BigInt pos, leading zeros, :c/# sub-indices, and sorts 4k events < 5ms", () => {
    const mk = (id: string, kind: ConvEvent["kind"], ts: number, pos?: string): ConvEvent =>
      ({ id, session: "s", ts, ...(pos !== undefined ? { pos } : {}), kind, text: "" }) as ConvEvent;

    const tricky = [
      mk("turn#10", "assistant_message", 1, "  000500"),
      mk("turn#2", "assistant_message", 1, "500"),
      mk("turn:C1", "assistant_message", 1, "000000000000000000500"),
      mk("turn:c0", "assistant_message", 1, "500"),
      mk("big-b", "assistant_message", 1, "9007199254740999"),
      mk("big-a", "assistant_message", 1, "9007199254740993"),
      mk("no-pos-2", "assistant_message", 200),
      mk("no-pos-1", "assistant_message", 100),
    ];
    tricky.sort(compareConvEvents);
    assert.deepEqual(
      tricky.map((e) => e.id),
      ["turn:c0", "turn:C1", "turn#2", "turn#10", "big-a", "big-b", "no-pos-1", "no-pos-2"],
    );

    // Regression: legacy/runtime callers passing numeric pos (e.g. pos: 0, 1, 2, -1, NaN) must not throw.
    const numericPosEvents = [
      { id: "n2", session: "s", ts: 200, pos: 2 as unknown as string, kind: "assistant_message", text: "b" } as ConvEvent,
      { id: "n0", session: "s", ts: 300, pos: 0 as unknown as string, kind: "assistant_message", text: "z" } as ConvEvent,
      { id: "s1", session: "s", ts: 150, pos: "1", kind: "assistant_message", text: "a" } as ConvEvent,
      { id: "nNeg", session: "s", ts: 50, pos: -5 as unknown as string, kind: "assistant_message", text: "neg" } as ConvEvent,
      { id: "nNan", session: "s", ts: 80, pos: Number.NaN as unknown as string, kind: "assistant_message", text: "nan" } as ConvEvent,
    ];
    numericPosEvents.sort(compareConvEvents);
    assert.deepEqual(
      numericPosEvents.map((e) => e.id),
      ["n0", "s1", "n2", "nNeg", "nNan"],
    );

    const bulk: ConvEvent[] = [];
    for (let i = 0; i < 4000; i += 1) {
      bulk.push(mk(`turn-${Math.floor(i / 4)}:c${i % 4}`, "assistant_message", 1000 + i, String(Math.floor(i / 4) * 100)));
    }
    bulk.reverse();
    const t0 = performance.now();
    bulk.sort(compareConvEvents);
    const elapsedMs = performance.now() - t0;
    assert.equal(bulk[0]!.id, "turn-0:c0");
    assert.equal(bulk[bulk.length - 1]!.id, "turn-999:c3");
    assert.ok(elapsedMs < 5, `expected 4,000-event sort < 5ms, got ${elapsedMs.toFixed(2)}ms`);
  });

  test("parseModelSwitchText fast-paths 20k prose strings in < 10ms while preserving ANSI/XML parsing", () => {
    const prose = "The quick brown fox jumps over the lazy dog without slash or angle brackets.";
    const t0 = performance.now();
    for (let i = 0; i < 20_000; i += 1) {
      assert.equal(parseModelSwitchText(prose), null);
    }
    const elapsedMs = performance.now() - t0;
    assert.ok(elapsedMs < 10, `expected 20k prose parseModelSwitchText < 10ms, got ${elapsedMs.toFixed(2)}ms`);

    // ANSI-wrapped slash command still works
    assert.deepEqual(parseModelSwitchText("\x1b[32m/model claude-opus-4-6\x1b[0m"), { model: "claude-opus-4-6" });
    assert.deepEqual(parseModelSwitchText("\u00a0/effort high"), { thinking: "high" });
  });

  test("askQuestion backward lookback skips 5,000 ANSI scrollback lines (< 25ms for 100 calls) with exact parity", () => {
    const lines = Array.from(
      { length: 5000 },
      (_, i) => `\x1b[36m[${i}] Regular terminal scrollback output with ANSI colors\x1b[0m`,
    );
    lines.push("❯ 1. Approve change", "  2. Reject change", "\x1b[0m   │   \x1b[0m", "   ");

    const choices = parseTerminalChoices(lines);
    assert.deepEqual(choices, [
      { key: "1", label: "Approve change", selected: true },
      { key: "2", label: "Reject change", selected: false },
    ]);
    assert.equal(terminalScreenShowsInteractivePrompt(lines), true);

    const t0 = performance.now();
    for (let i = 0; i < 100; i += 1) {
      parseTerminalChoices(lines);
      terminalScreenShowsInteractivePrompt(lines);
    }
    const elapsedMs = performance.now() - t0;
    assert.ok(elapsedMs < 25, `expected 100x 5k-line askQuestion scans < 25ms, got ${elapsedMs.toFixed(2)}ms`);
  });
});
