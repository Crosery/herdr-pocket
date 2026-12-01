import assert from "node:assert/strict";
import { createCipheriv } from "node:crypto";
import { describe, test } from "node:test";
import {
  DIRECT_FROM_HOST,
  DIRECT_FROM_PHONE,
  DirectCipher,
  FILES_IGNORED,
  FILES_LIMITS,
  HERDR_COMMANDS,
  LARGE_PUT_LIMITS,
  OPENAI_REALTIME_VOICES,
  PORTAL_BIN_MAGIC,
  PROTOCOL_VERSION,
  PROVIDER_PRESETS,
  PUT_LIMITS,
  SHELL_HARNESSES,
  STATUS_ORDER,
  TRANSCRIBE_FORMATS,
  TRANSCRIBE_LIMITS,
  agentKey,
  agentProgram,
  applyRows,
  decodeBinaryPortalStreamFrame,
  diffRows,
  directNonce,
  encodeBinaryPortalStreamFrame,
  isOtherProgram,
  jsChaCha20Poly1305,
  normalizeStatus,
  parseAgentKey,
  rowsChange,
  utf8Decode,
  utf8Encode,
  voiceCatalogFor,
  type AgentSource,
  type PortalBinaryFrameMeta,
} from "../src/index.ts";

/** Deterministic Mulberry32 PRNG for reproducible property-based tests. */
function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 0x1_0000_0000;
  };
}

function rngInt(rng: () => number, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

function rngBytes(rng: () => number, len: number): Uint8Array {
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) out[i] = Math.floor(rng() * 256);
  return out;
}

describe("safety: wire primitives, identifiers, status & constants", () => {
  test("PROTOCOL_VERSION and static contract tables satisfy structural invariants", () => {
    assert.equal(PROTOCOL_VERSION, 1);
    assert.equal(PORTAL_BIN_MAGIC, 0x504b4631);
    assert.ok(PUT_LIMITS.files > 0 && PUT_LIMITS.fileBytes > 0 && PUT_LIMITS.totalBytes >= PUT_LIMITS.fileBytes);
    assert.ok(PUT_LIMITS.mimes.length >= 4);
    assert.ok(LARGE_PUT_LIMITS.maxFileBytes > LARGE_PUT_LIMITS.chunkBytes);
    assert.ok(FILES_LIMITS.list > 0 && FILES_LIMITS.listMax >= FILES_LIMITS.list);
    assert.ok(FILES_LIMITS.read > 0 && FILES_LIMITS.readMax >= FILES_LIMITS.read);
    assert.ok(FILES_IGNORED.includes(".git") && FILES_IGNORED.includes("node_modules"));
    assert.ok(TRANSCRIBE_FORMATS.includes("audio/webm") && TRANSCRIBE_LIMITS.maxBytes > 0);
    assert.ok(SHELL_HARNESSES.has("zsh") && SHELL_HARNESSES.has("bash") && SHELL_HARNESSES.has("pwsh"));

    const presetIds = PROVIDER_PRESETS.map((p) => p.id);
    assert.equal(new Set(presetIds).size, presetIds.length, "provider preset IDs must be unique");
    for (const p of PROVIDER_PRESETS) {
      assert.ok(p.id.length > 0 && p.label.length > 0);
      assert.match(p.baseUrl, /^https?:\/\//);
    }

    for (const [cmd, spec] of Object.entries(HERDR_COMMANDS)) {
      assert.match(cmd, /^[a-z]+\.[a-z]+$/);
      assert.equal(typeof spec.confirm, "boolean");
      assert.ok(Array.isArray(spec.args) && spec.args.length >= 1);
      assert.ok(spec.about.length > 0);
    }
  });

  test("voiceCatalogFor returns cloned voice options without mutating constants", () => {
    const oai = voiceCatalogFor("openai-realtime");
    assert.equal(oai.provider, "openai-realtime");
    assert.equal(oai.defaultVoice, "marin");
    assert.equal(oai.voices.length, OPENAI_REALTIME_VOICES.length);
    assert.ok(oai.voices.some((v) => v.id === oai.defaultVoice));

    oai.voices[0]!.label = "MUTATED";
    assert.notEqual(OPENAI_REALTIME_VOICES[0]!.label, "MUTATED");

    const moss = voiceCatalogFor("moss-live");
    assert.deepEqual(moss, { provider: "moss-live", voices: [] });
  });

  test("agentKey and parseAgentKey handle happy paths, colons/slashes in localId, and malformed inputs", () => {
    const sources: AgentSource[] = ["hc", "herdr", "uniflo"];
    for (const source of sources) {
      for (const [deviceId, localId] of [
        ["dev-1", "t42"],
        ["host_alpha", "claude:session-123:sub/1"],
        ["d", "x"],
        ["dev.example", "pane:0/1:2"],
      ] as const) {
        const key = agentKey(deviceId, source, localId);
        assert.deepEqual(parseAgentKey(key), { deviceId, source, localId });
      }
    }

    for (const bad of [
      "",
      "/",
      "/hc:t1",
      "dev/",
      "dev/hc",
      "dev/:t1",
      "dev/unknown:t1",
      "dev/HC:t1",
      "dev/herdr",
      "no-slash:hc:t1",
    ]) {
      assert.equal(parseAgentKey(bad), null, `expected null for ${JSON.stringify(bad)}`);
    }
  });

  test("agentProgram and isOtherProgram obey boundary and transition rules", () => {
    assert.equal(agentProgram({ isShell: true, programPid: 1234 }), "shell");
    assert.equal(agentProgram({ isShell: true, programPid: undefined }), "shell");
    assert.equal(agentProgram({ isShell: false, programPid: 1 }), "pid:1");
    assert.equal(agentProgram({ isShell: false, programPid: 0 }), null);
    assert.equal(agentProgram({ isShell: false, programPid: -1 }), null);
    assert.equal(agentProgram({ isShell: false, programPid: Number.NaN }), null);
    assert.equal(agentProgram({ isShell: false, programPid: undefined }), null);

    assert.equal(isOtherProgram("pid:10", "pid:20"), true);
    assert.equal(isOtherProgram("pid:10", "shell"), true);
    assert.equal(isOtherProgram("shell", "pid:10"), true);
    assert.equal(isOtherProgram("pid:10", "pid:10"), false);
    assert.equal(isOtherProgram("shell", "shell"), false);
    assert.equal(isOtherProgram(null, "pid:10"), false);
    assert.equal(isOtherProgram("pid:10", null), false);
    assert.equal(isOtherProgram(undefined, undefined), false);
    assert.equal(isOtherProgram("", "pid:10"), false);
  });

  test("normalizeStatus maps aliases case-insensitively and STATUS_ORDER prioritizes blocked first", () => {
    assert.equal(normalizeStatus("working"), "working");
    assert.equal(normalizeStatus("WORK"), "working");
    assert.equal(normalizeStatus("Busy"), "working");
    assert.equal(normalizeStatus("blocked"), "blocked");
    assert.equal(normalizeStatus("waiting"), "blocked");
    assert.equal(normalizeStatus("needs_input"), "blocked");
    assert.equal(normalizeStatus("error"), "blocked");
    assert.equal(normalizeStatus("FAILED"), "blocked");
    assert.equal(normalizeStatus("done"), "done");
    assert.equal(normalizeStatus("idle"), "idle");
    assert.equal(normalizeStatus(""), "unknown");
    assert.equal(normalizeStatus(null), "unknown");
    assert.equal(normalizeStatus(undefined), "unknown");
    assert.equal(normalizeStatus("mystery"), "unknown");

    assert.ok(STATUS_ORDER.blocked < STATUS_ORDER.working);
    assert.ok(STATUS_ORDER.working < STATUS_ORDER.done);
    assert.ok(STATUS_ORDER.done < STATUS_ORDER.idle);
    assert.ok(STATUS_ORDER.idle < STATUS_ORDER.unknown);
  });
});

describe("safety: terminal row diff/apply (L2 boundary + L5 seeded PBT)", () => {
  test("diffRows, rowsChange, and applyRows handle empty, scroll, shrink, grow, and defensive edge cases", () => {
    assert.equal(rowsChange(["a", "b"], ["a", "b"]), null);
    assert.deepEqual(rowsChange(null, ["a", "b"]), { lines: ["a", "b"] });
    assert.deepEqual(rowsChange(["a"], []), { lines: [] });
    assert.equal(rowsChange([], []), null);

    // Pure scroll up of 2 lines in a 10-line screen should emit shift=2 and compact diff.
    const prev = Array.from({ length: 10 }, (_, i) => `line-${i}-content-payload`);
    const next = [...prev.slice(2), "new-line-a", "new-line-b"];
    const d = diffRows(prev, next);
    assert.equal(d.shift, 2);
    assert.equal(d.length, 10);
    assert.deepEqual(d.set, [
      [8, "new-line-a"],
      [9, "new-line-b"],
    ]);
    assert.deepEqual(applyRows(prev, d), next);

    // Defensive handling in applyRows: lines override, negative shift, out-of-range/non-integer indices ignored.
    assert.deepEqual(applyRows(["x"], { lines: ["y", "z"] }), ["y", "z"]);
    assert.deepEqual(applyRows(["a", "b"], { shift: -5, length: 2 }), ["a", "b"]);
    assert.deepEqual(
      applyRows(["a", "b"], {
        length: 2,
        set: [
          [-1, "neg"],
          [2, "oob"],
          [1.5, "float"],
          [0, 123 as unknown as string],
          [1, "ok"],
        ],
      }),
      ["a", "ok"],
    );
  });

  test("PBT (300 seeded cases): diffRows and rowsChange roundtrip cleanly through applyRows", () => {
    const rng = createRng(0x51a7f00d);
    const vocab = [
      "",
      "prompt> ",
      "\x1b[32mOK\x1b[0m",
      "build step complete",
      "中文输出 · 状态正常",
      "   indented line   ",
      "line with \u200B zero-width",
      "────────────",
    ];

    for (let tc = 0; tc < 300; tc++) {
      const prevLen = rngInt(rng, 0, 40);
      const prev = Array.from({ length: prevLen }, () =>
        rng() < 0.7 ? vocab[rngInt(rng, 0, vocab.length - 1)]! : `row-${rngInt(rng, 0, 12)}`,
      );

      // Construct next via scroll + edits + length mutation so scrolledBy sees realistic & adversarial patterns.
      const scroll = prevLen > 0 ? rngInt(rng, 0, Math.min(prevLen, 10)) : 0;
      const next = prev.slice(scroll);
      const targetLen = rngInt(rng, 0, 45);
      while (next.length < targetLen) {
        next.push(vocab[rngInt(rng, 0, vocab.length - 1)]!);
      }
      next.length = targetLen;
      const edits = rngInt(rng, 0, 8);
      for (let e = 0; e < edits && next.length > 0; e++) {
        next[rngInt(rng, 0, next.length - 1)] = `mut-${tc}-${e}`;
      }

      const d = diffRows(prev, next);
      assert.deepEqual(applyRows(prev, d), next, `diffRows roundtrip failed at seed case ${tc}`);

      const change = rowsChange(prev, next);
      const identical = prev.length === next.length && prev.every((line, i) => line === next[i]);
      if (identical) {
        assert.equal(change, null, `expected null rowsChange for identical frames at case ${tc}`);
      } else {
        assert.ok(change !== null, `expected non-null rowsChange for differing frames at case ${tc}`);
        assert.deepEqual(applyRows(prev, change), next, `rowsChange roundtrip failed at case ${tc}`);
      }
    }
  });
});

describe("safety: ChaCha20-Poly1305 AEAD, DirectCipher & directNonce (L2 + L5 Differential Oracle)", () => {
  test("directNonce encodes direction byte and 64-bit big-endian counter across boundaries", () => {
    assert.deepEqual(
      [...directNonce(DIRECT_FROM_PHONE, 0)],
      [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    );
    assert.deepEqual(
      [...directNonce(DIRECT_FROM_HOST, 1)],
      [2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1],
    );
    assert.deepEqual(
      [...directNonce(DIRECT_FROM_PHONE, 0x01020304)],
      [1, 0, 0, 0, 0, 0, 0, 0, 1, 2, 3, 4],
    );
    assert.deepEqual(
      [...directNonce(DIRECT_FROM_HOST, 0x1_0000_0000)],
      [2, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0],
    );
    // Max safe integer: 0x001fffffffffffff
    assert.deepEqual(
      [...directNonce(DIRECT_FROM_PHONE, Number.MAX_SAFE_INTEGER)],
      [1, 0, 0, 0, 0x00, 0x1f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff],
    );
  });

  test("jsChaCha20Poly1305 matches Node OpenSSL chacha20-poly1305 bit-for-bit across 256 seeded & boundary vectors", () => {
    const rng = createRng(0xc4ac4a20);
    const explicitLengths = [0, 1, 2, 15, 16, 17, 31, 32, 33, 63, 64, 65, 127, 128, 129, 255, 256, 512, 1024];

    const checkOne = (key: Uint8Array, nonce: Uint8Array, plain: Uint8Array, label: string) => {
      const cipher = createCipheriv("chacha20-poly1305", key, nonce, { authTagLength: 16 });
      const expected = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);

      const sealed = jsChaCha20Poly1305.seal(key, nonce, plain);
      assert.deepEqual(Buffer.from(sealed), expected, `seal mismatch (${label})`);

      const opened = jsChaCha20Poly1305.open(key, nonce, sealed);
      assert.ok(opened !== null, `open returned null (${label})`);
      assert.deepEqual(Buffer.from(opened), Buffer.from(plain), `open mismatch (${label})`);
    };

    // Extreme boundary keys/nonces/plaintexts (all 0x00 and all 0xff to stress Poly1305 carry/freeze).
    checkOne(new Uint8Array(32), new Uint8Array(12), new Uint8Array(0), "all-zero-empty");
    checkOne(new Uint8Array(32).fill(0xff), new Uint8Array(12).fill(0xff), new Uint8Array(256).fill(0xff), "all-ff-256");

    for (const len of explicitLengths) {
      checkOne(rngBytes(rng, 32), rngBytes(rng, 12), rngBytes(rng, len), `boundary-len-${len}`);
    }

    for (let i = 0; i < 256; i++) {
      const len = rngInt(rng, 0, 300);
      checkOne(rngBytes(rng, 32), rngBytes(rng, 12), rngBytes(rng, len), `seeded-${i}`);
    }
  });

  test("jsChaCha20Poly1305 rejects invalid key/nonce sizes, truncated ciphertexts, and every single-bit flip", () => {
    const key = new Uint8Array(32).fill(0x42);
    const nonce = new Uint8Array(12).fill(0x24);
    const plain = utf8Encode("authenticated payload");

    assert.throws(() => jsChaCha20Poly1305.seal(new Uint8Array(31), nonce, plain));
    assert.throws(() => jsChaCha20Poly1305.seal(new Uint8Array(33), nonce, plain));
    assert.throws(() => jsChaCha20Poly1305.seal(key, new Uint8Array(11), plain));
    assert.throws(() => jsChaCha20Poly1305.seal(key, new Uint8Array(13), plain));

    const sealed = jsChaCha20Poly1305.seal(key, nonce, plain);
    assert.equal(jsChaCha20Poly1305.open(new Uint8Array(31), nonce, sealed), null);
    assert.equal(jsChaCha20Poly1305.open(key, new Uint8Array(11), sealed), null);
    assert.equal(jsChaCha20Poly1305.open(key, nonce, sealed.subarray(0, 15)), null);
    assert.equal(jsChaCha20Poly1305.open(key, nonce, new Uint8Array(0)), null);

    // Wrong key & wrong nonce must fail authentication.
    const badKey = new Uint8Array(key);
    badKey[0]! ^= 1;
    assert.equal(jsChaCha20Poly1305.open(badKey, nonce, sealed), null);
    const badNonce = new Uint8Array(nonce);
    badNonce[11]! ^= 1;
    assert.equal(jsChaCha20Poly1305.open(key, badNonce, sealed), null);

    // Every single byte flip across both ciphertext and 16-byte tag must fail.
    for (let i = 0; i < sealed.length; i++) {
      const tampered = new Uint8Array(sealed);
      tampered[i]! ^= 0x01;
      assert.equal(jsChaCha20Poly1305.open(key, nonce, tampered), null, `tamper undetected at byte ${i}`);
    }
  });

  test("DirectCipher enforces direction isolation, ordering, replay rejection, and non-advancing failure", () => {
    const key = new Uint8Array(32).map((_, i) => (i * 11 + 5) & 0xff);
    const phone = new DirectCipher(jsChaCha20Poly1305, key, DIRECT_FROM_PHONE);
    const host = new DirectCipher(jsChaCha20Poly1305, key, DIRECT_FROM_HOST);

    const p0 = phone.seal("");
    const p1 = phone.seal("hello 世界 \u200B 𝄞");
    const h0 = host.seal("ack-0");

    // Self-reflection must fail (wrong direction byte).
    assert.equal(phone.open(p0), null);
    assert.equal(host.open(h0), null);

    // Out-of-order p1 before p0 fails without advancing host receive counter.
    assert.equal(host.open(p1), null);
    assert.equal(host.open(p0), "");
    // Replaying p0 fails.
    assert.equal(host.open(p0), null);
    // p1 now opens cleanly.
    assert.equal(host.open(p1), "hello 世界 \u200B 𝄞");
    // Host -> phone works independently on its own direction counter.
    assert.equal(phone.open(h0), "ack-0");
  });
});

describe("safety: binary portal frames & UTF-8 codecs (L2 + L5 PBT)", () => {
  test("encodeBinaryPortalStreamFrame / decodeBinaryPortalStreamFrame roundtrip and reject malformed packets", () => {
    const meta: PortalBinaryFrameMeta = {
      portalId: "portal-1",
      seq: 42,
      mime: "image/webp",
      width: 1280,
      height: 720,
      at: 1700000000000,
      url: "https://example.com/中文",
    };
    const img = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 1, 2, 3, 255]);
    const packet = encodeBinaryPortalStreamFrame("stream-α", meta, img);
    const decoded = decodeBinaryPortalStreamFrame(packet);
    assert.ok(decoded !== null);
    assert.equal(decoded.id, "stream-α");
    assert.deepEqual(decoded.meta, meta);
    assert.deepEqual([...decoded.bytes], [...img]);

    // Empty image bytes are valid.
    const emptyPkt = encodeBinaryPortalStreamFrame("s0", meta, new Uint8Array(0));
    const decodedEmpty = decodeBinaryPortalStreamFrame(emptyPkt);
    assert.ok(decodedEmpty !== null && decodedEmpty.bytes.byteLength === 0);

    // Malformed / boundary packets must return null without throwing.
    assert.equal(decodeBinaryPortalStreamFrame(new Uint8Array(0)), null);
    assert.equal(decodeBinaryPortalStreamFrame(new Uint8Array(7)), null);
    const badMagic = new Uint8Array(packet);
    badMagic[0] = 0x00;
    assert.equal(decodeBinaryPortalStreamFrame(badMagic), null);

    // jsonLen === 0
    const zeroLen = new Uint8Array([0x50, 0x4b, 0x46, 0x31, 0, 0, 0, 0]);
    assert.equal(decodeBinaryPortalStreamFrame(zeroLen), null);

    // jsonLen > packet.byteLength - 8
    const trunc = packet.subarray(0, 12);
    assert.equal(decodeBinaryPortalStreamFrame(trunc), null);

    // jsonLen > 512 KiB limit
    const overLimitLen = 512 * 1024 + 1;
    const huge = new Uint8Array(8 + overLimitLen);
    huge.set([0x50, 0x4b, 0x46, 0x31], 0);
    huge[4] = (overLimitLen >>> 24) & 0xff;
    huge[5] = (overLimitLen >>> 16) & 0xff;
    huge[6] = (overLimitLen >>> 8) & 0xff;
    huge[7] = overLimitLen & 0xff;
    assert.equal(decodeBinaryPortalStreamFrame(huge), null);

    // Invalid JSON inside header
    const badJsonBytes = utf8Encode("{broken");
    const badJson = new Uint8Array(8 + badJsonBytes.length);
    badJson.set([0x50, 0x4b, 0x46, 0x31, 0, 0, 0, badJsonBytes.length], 0);
    badJson.set(badJsonBytes, 8);
    assert.equal(decodeBinaryPortalStreamFrame(badJson), null);

    // Missing required fields (id or meta.portalId)
    for (const obj of [{ meta: { portalId: "p" } }, { id: "s", meta: {} }, { id: 123, meta: { portalId: "p" } }, null]) {
      const jb = utf8Encode(JSON.stringify(obj));
      const p = new Uint8Array(8 + jb.length);
      p.set([0x50, 0x4b, 0x46, 0x31, 0, 0, 0, jb.length], 0);
      p.set(jb, 8);
      assert.equal(decodeBinaryPortalStreamFrame(p), null);
    }
  });

  test("PBT (128 seeded cases): binary portal frame encode/decode roundtrip and random fuzz safety", () => {
    const rng = createRng(0x504b4631);
    for (let i = 0; i < 128; i++) {
      const payload = rngBytes(rng, rngInt(rng, 0, 512));
      const meta: PortalBinaryFrameMeta = {
        portalId: `p-${i}`,
        seq: i,
        mime: i % 3 === 0 ? "image/jpeg" : i % 3 === 1 ? "image/png" : "image/webp",
        width: rngInt(rng, 1, 3840),
        height: rngInt(rng, 1, 2160),
        at: 1700000000000 + i,
      };
      const pkt = encodeBinaryPortalStreamFrame(`s-${i}`, meta, payload);
      const dec = decodeBinaryPortalStreamFrame(pkt);
      assert.ok(dec !== null);
      assert.equal(dec.id, `s-${i}`);
      assert.deepEqual(dec.meta, meta);
      assert.deepEqual([...dec.bytes], [...payload]);

      // Arbitrary random garbage never throws.
      const junk = rngBytes(rng, rngInt(rng, 0, 64));
      assert.doesNotThrow(() => decodeBinaryPortalStreamFrame(junk));
    }
  });

  test("utf8Encode and utf8Decode match across native TextEncoder/TextDecoder and pure-JS fallback", () => {
    const samples = [
      "",
      "plain ascii 0123456789 !@#$%^&*()",
      "Café naïve résumé — 日本語・한국어・简体中文",
      "zero-width:\u200B\u200C\u200D\uFEFF soft-hyphen:\u00AD",
      "surrogates: 𝄞 𐍈 𠀀 𐐷",
      "x".repeat(9000) + "中".repeat(3000) + "𝄞".repeat(1000),
    ];

    const nativeEncoded = samples.map((s) => utf8Encode(s));
    for (let i = 0; i < samples.length; i++) {
      assert.equal(utf8Decode(nativeEncoded[i]!), samples[i]);
    }

    // Exercise pure-JS fallback by temporarily shadowing TextEncoder / TextDecoder.
    const g = globalThis as Record<string, unknown>;
    const origEnc = g.TextEncoder;
    const origDec = g.TextDecoder;
    try {
      g.TextEncoder = undefined;
      g.TextDecoder = undefined;
      for (let i = 0; i < samples.length; i++) {
        const fbEnc = utf8Encode(samples[i]!);
        assert.deepEqual([...fbEnc], [...nativeEncoded[i]!], `fallback utf8Encode mismatch for sample ${i}`);
        assert.equal(utf8Decode(fbEnc), samples[i], `fallback utf8Decode mismatch for sample ${i}`);
      }
    } finally {
      g.TextEncoder = origEnc;
      g.TextDecoder = origDec;
    }
  });
});
