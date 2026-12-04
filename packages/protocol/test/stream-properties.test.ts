import assert from "node:assert/strict";
import test from "node:test";
import {
  applyRows,
  compareConvEvents,
  diffRows,
  directNonce,
  DirectCipher,
  DIRECT_FROM_PHONE,
  DIRECT_FROM_HOST,
  jsChaCha20Poly1305,
  rowsChange,
  utf8Encode,
  type ConvEvent,
} from "../src/index.ts";
import { seeded } from "../../../tests/_seed.ts";

test("row patches reconstruct the entire next paint, including duplicate, empty, scrolled and resized rows", () => {
  const pick = seeded(214);
  let prev: string[] = [];
  for (let i = 0; i < 2000; i++) {
    let next = prev.slice(pick(4));
    next.length = pick(38);
    next = Array.from(next, (line) => line ?? "");
    for (let j = 0; j < next.length; j++) if (pick(8) === 0) next[j] = ["", "猫", "red", "blue"][pick(4)]!;
    const change = rowsChange(prev, next);
    assert.deepEqual(change ? applyRows(prev, change) : prev, next);
    assert.deepEqual(applyRows(prev, diffRows(prev, next)), next);
    prev = next;
  }
});

test("nonce construction rejects counters outside the domain where JS increments are injective", () => {
  for (const n of [-1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1])
    assert.throws(() => directNonce(DIRECT_FROM_HOST, n), RangeError);
});

test("fallback UTF-8 encoder is byte-identical to TextEncoder for arbitrary UTF-16, including unpaired surrogates", () => {
  const native = new TextEncoder(),
    pick = seeded(196);
  const desc = Object.getOwnPropertyDescriptor(globalThis, "TextEncoder")!;
  try {
    Object.defineProperty(globalThis, "TextEncoder", { ...desc, value: undefined });
    for (let i = 0; i < 600; i++) {
      const s = Array.from({ length: pick(32) }, () =>
        String.fromCharCode(pick(2) ? pick(65536) : 0xd800 + pick(2048))
      ).join("");
      assert.deepEqual(utf8Encode(s), native.encode(s), `case ${i}`);
    }
  } finally {
    Object.defineProperty(globalThis, "TextEncoder", desc);
  }
});

test("DirectCipher consumes one receive slot only after successful authentication, in both directions", () => {
  const pick = seeded(350),
    key = Uint8Array.from({ length: 32 }, () => pick(256));
  const peers = [
    new DirectCipher(jsChaCha20Poly1305, key, DIRECT_FROM_PHONE),
    new DirectCipher(jsChaCha20Poly1305, key, DIRECT_FROM_HOST),
  ];
  for (let i = 0; i < 250; i++) {
    const d = pick(2),
      send = peers[d]!,
      recv = peers[1 - d]!;
    const msg = Uint8Array.from({ length: pick(128) }, () => pick(256));
    const a = send.sealBytes(msg),
      b = send.seal("next");
    const bad = a.slice();
    bad[pick(a.length)]! ^= 1;
    assert.equal(recv.openBytes(b), null);
    assert.equal(recv.openBytes(bad), null);
    assert.deepEqual(recv.openBytes(a), msg);
    assert.equal(recv.openBytes(a), null);
    assert.equal(recv.open(b), "next");
  }
});

test("BUG-PU-06: compareConvEvents agrees with an independent lexicographic tuple on mixed positions, suffixes and phases", () => {
  const pick = seeded(609),
    kinds = ["user_message", "reasoning", "assistant_message"] as const;
  const positions = [undefined, "", "bad", "0", "001", "1:2", " 1", "11111111111111111111111", "7foo"];
  const events: ConvEvent[] = Array.from({ length: 350 }, () => ({
    session: "session",
    kind: kinds[pick(3)]!,
    text: "",
    pos: positions[pick(positions.length)],
    ts: pick(3),
    id: ["a", "ab", ""][pick(3)] + ["", "#2", "#02", ":C2", ":c10", "#9007199254740992"][pick(6)],
  }));
  function tuple(e: ConvEvent): (string | number | bigint)[] {
    const pos = /^\s*(\d+)/.exec(e.pos ?? "");
    if (!pos) return [1, e.ts, e.id];
    const suffix = /(?:#|:c)(\d+)$/i.exec(e.id);
    const has = suffix !== null && Number.isSafeInteger(Number(suffix[1]));
    return [
      0,
      BigInt(pos[1]!),
      kinds.indexOf(e.kind as (typeof kinds)[number]),
      has ? e.id.slice(0, suffix.index) : e.id,
      Number(has),
      has ? Number(suffix[1]) : 0,
      e.id,
    ];
  }
  for (const a of events)
    for (const b of events) {
      const x = tuple(a),
        y = tuple(b);
      let expected = 0;
      for (let j = 0; j < x.length && !expected; j++) expected = x[j]! < y[j]! ? -1 : x[j]! > y[j]! ? 1 : 0;
      assert.equal(Math.sign(compareConvEvents(a, b)), expected);
    }
});

test("fallback UTF-8 decoding strips only an initial BOM and matches native replacement behavior", async () => {
  const { utf8Decode } = await import("../src/index.ts");
  const desc = Object.getOwnPropertyDescriptor(globalThis, "TextDecoder")!;
  const native = new TextDecoder(),
    pick = seeded(4671);
  try {
    Object.defineProperty(globalThis, "TextDecoder", { ...desc, value: undefined });
    for (let i = 0; i < 750; i++) {
      const bytes = Uint8Array.from([
        ...(i % 2 ? [] : [0xef, 0xbb, 0xbf]),
        ...Array.from({ length: pick(25) }, () => pick(256)),
        0xef,
        0xbb,
        0xbf,
      ]);
      assert.equal(utf8Decode(bytes), native.decode(bytes), `case ${i}`);
    }
  } finally {
    Object.defineProperty(globalThis, "TextDecoder", desc);
  }
});
