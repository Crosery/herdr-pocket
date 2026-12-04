/**
 * Zero-dependency, self-contained inline WebAssembly RFC 8439 ChaCha20-Poly1305 (empty AAD) kernel.
 *
 * Uses native WASM `i32.rotl` for ChaCha20 and native 64-bit `i64.mul` (5x26-bit limbs) for
 * Poly1305, compiling synchronously in <1ms with zero external dependencies or opaque blobs.
 * Automatically returns `null` on runtimes without WebAssembly (e.g. Hermes) or strict CSP so
 * `jsChaCha20Poly1305` seamlessly falls back to pure TypeScript.
 */

// WebAssembly binary format constants
const TYPE_I32 = 0x7f;
const TYPE_I64 = 0x7e;
const TYPE_V128 = 0x7b;
const OP_SIMD_PREFIX = 0xfd;
// SIMD opcodes (LEB128 after 0xfd):
const SIMD_V128_LOAD = 0;
const SIMD_V128_STORE = 11;
const SIMD_V128_CONST = 12;
const SIMD_I8X16_SHUFFLE = 13;
const SIMD_I32X4_SPLAT = 17;
const SIMD_V128_OR = 80;
const SIMD_V128_XOR = 81;
const SIMD_I32X4_SHL = 171;
const SIMD_I32X4_SHR_U = 173;
const SIMD_I32X4_ADD = 174;

const OP_BLOCK = 0x02;
const OP_LOOP = 0x03;
const OP_IF = 0x04;
const OP_ELSE = 0x05;
const OP_END = 0x0b;
const OP_BR = 0x0c;
const OP_BR_IF = 0x0d;
const OP_CALL = 0x10;
const OP_LOCAL_GET = 0x20;
const OP_LOCAL_SET = 0x21;
const OP_LOCAL_TEE = 0x22;
const OP_I32_LOAD = 0x28;
const OP_I64_LOAD = 0x29;
const OP_I32_LOAD8_U = 0x2d;
const OP_I64_LOAD32_U = 0x35;
const OP_I32_STORE = 0x36;
const OP_I32_STORE8 = 0x3a;
const OP_I32_CONST = 0x41;
const OP_I64_CONST = 0x42;
const OP_I32_EQZ = 0x45;
const OP_I32_LT_U = 0x49;
const OP_I32_GT_U = 0x4b;
const OP_I32_GE_U = 0x4f;
const OP_I32_ADD = 0x6a;
const OP_I32_SUB = 0x6b;
const OP_I32_AND = 0x71;
const OP_I32_OR = 0x72;
const OP_I32_XOR = 0x73;
const OP_I32_SHR_U = 0x76;
const OP_I32_ROTL = 0x77;
const OP_I64_ADD = 0x7c;
const OP_I64_SUB = 0x7d;
const OP_I64_MUL = 0x7e;
const OP_I64_AND = 0x83;
const OP_I64_OR = 0x84;
const OP_I64_XOR = 0x85;
const OP_I64_SHL = 0x86;
const OP_I64_SHR_U = 0x88;
const OP_I32_WRAP_I64 = 0xa7;
const OP_I64_EXTEND_I32_U = 0xad;
const VOID_BLOCK = 0x40;

// Fixed linear-memory layout:
//   0..31:   key (32B)
//  32..43:   nonce (12B)
//  48..111:  block0 / scratch (64B)
// 112..127:  computed tag (16B)
// 128..143:  tail block scratch (16B)
// 256..:     payload buffer (in-place plaintext / ciphertext + 16B tag)
const KEY_OFF = 0;
const NONCE_OFF = 32;
const BLOCK0_OFF = 48;
const TAG_OFF = 112;
const TAIL_OFF = 128;
const DATA_OFF = 256;

function uleb(out: number[], v: number): void {
  let n = v >>> 0;
  do {
    let b = n & 0x7f;
    n >>>= 7;
    if (n !== 0) b |= 0x80;
    out.push(b);
  } while (n !== 0);
}

function sleb32(out: number[], v: number): void {
  let n = v | 0;
  while (true) {
    const b = n & 0x7f;
    n >>= 7;
    if ((n === 0 && (b & 0x40) === 0) || (n === -1 && (b & 0x40) !== 0)) {
      out.push(b);
      return;
    }
    out.push(b | 0x80);
  }
}

function sleb64(out: number[], v: bigint): void {
  let n = v;
  while (true) {
    const b = Number(n & 0x7fn);
    n >>= 7n;
    if ((n === 0n && (b & 0x40) === 0) || (n === -1n && (b & 0x40) !== 0)) {
      out.push(b);
      return;
    }
    out.push(b | 0x80);
  }
}

function section(id: number, body: number[]): number[] {
  const out = [id];
  uleb(out, body.length);
  for (let i = 0; i < body.length; i += 1) out.push(body[i]!);
  return out;
}

function encodeStr(s: string): number[] {
  const out: number[] = [];
  uleb(out, s.length);
  for (let i = 0; i < s.length; i += 1) out.push(s.charCodeAt(i));
  return out;
}

function encodeFuncBody(localGroups: Array<[number, number]>, code: number[]): number[] {
  const body: number[] = [];
  uleb(body, localGroups.length);
  for (const [count, type] of localGroups) {
    uleb(body, count);
    body.push(type);
  }
  for (let i = 0; i < code.length; i += 1) body.push(code[i]!);
  body.push(OP_END);
  const wrapped: number[] = [];
  uleb(wrapped, body.length);
  for (let i = 0; i < body.length; i += 1) wrapped.push(body[i]!);
  return wrapped;
}

class Asm {
  readonly b: number[] = [];
  op(o: number): this {
    this.b.push(o);
    return this;
  }
  i32(v: number): this {
    this.b.push(OP_I32_CONST);
    sleb32(this.b, v);
    return this;
  }
  i64(v: bigint): this {
    this.b.push(OP_I64_CONST);
    sleb64(this.b, v);
    return this;
  }
  get(idx: number): this {
    this.b.push(OP_LOCAL_GET);
    uleb(this.b, idx);
    return this;
  }
  set(idx: number): this {
    this.b.push(OP_LOCAL_SET);
    uleb(this.b, idx);
    return this;
  }
  tee(idx: number): this {
    this.b.push(OP_LOCAL_TEE);
    uleb(this.b, idx);
    return this;
  }
  load32(off = 0, align = 0): this {
    this.b.push(OP_I32_LOAD);
    uleb(this.b, align);
    uleb(this.b, off);
    return this;
  }
  load8u(off = 0): this {
    this.b.push(OP_I32_LOAD8_U, 0);
    uleb(this.b, off);
    return this;
  }
  load64(off = 0, align = 3): this {
    this.b.push(OP_I64_LOAD);
    uleb(this.b, align);
    uleb(this.b, off);
    return this;
  }
  load64u32(off = 0, align = 0): this {
    this.b.push(OP_I64_LOAD32_U);
    uleb(this.b, align);
    uleb(this.b, off);
    return this;
  }
  store32(off = 0, align = 0): this {
    this.b.push(OP_I32_STORE);
    uleb(this.b, align);
    uleb(this.b, off);
    return this;
  }
  store8(off = 0): this {
    this.b.push(OP_I32_STORE8, 0);
    uleb(this.b, off);
    return this;
  }
  call(fnIdx: number): this {
    this.b.push(OP_CALL);
    uleb(this.b, fnIdx);
    return this;
  }
  block(): this {
    this.b.push(OP_BLOCK, VOID_BLOCK);
    return this;
  }
  loop(): this {
    this.b.push(OP_LOOP, VOID_BLOCK);
    return this;
  }
  ifVoid(): this {
    this.b.push(OP_IF, VOID_BLOCK);
    return this;
  }
  br(depth: number): this {
    this.b.push(OP_BR);
    uleb(this.b, depth);
    return this;
  }
  brIf(depth: number): this {
    this.b.push(OP_BR_IF);
    uleb(this.b, depth);
    return this;
  }
  simd(subOp: number): this {
    this.b.push(OP_SIMD_PREFIX);
    uleb(this.b, subOp);
    return this;
  }
  v128Load(off = 0, align = 4): this {
    this.simd(SIMD_V128_LOAD);
    uleb(this.b, align);
    uleb(this.b, off);
    return this;
  }
  v128Store(off = 0, align = 4): this {
    this.simd(SIMD_V128_STORE);
    uleb(this.b, align);
    uleb(this.b, off);
    return this;
  }
  v128ConstI32x4(v0: number, v1: number, v2: number, v3: number): this {
    this.simd(SIMD_V128_CONST);
    for (const v of [v0, v1, v2, v3]) {
      this.b.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
    }
    return this;
  }
  i8x16Shuffle(lanes: readonly number[]): this {
    this.simd(SIMD_I8X16_SHUFFLE);
    for (let i = 0; i < 16; i += 1) this.b.push(lanes[i]!);
    return this;
  }
}

function emitChaChaQuarterRound(a: Asm, ia: number, ib: number, ic: number, id: number): void {
  // a += b; d = rotl(d ^ a, 16)
  a.get(ia).get(ib).op(OP_I32_ADD).tee(ia).get(id).op(OP_I32_XOR).i32(16).op(OP_I32_ROTL).tee(id);
  // c += d; b = rotl(b ^ c, 12)
  a.get(ic).op(OP_I32_ADD).tee(ic).get(ib).op(OP_I32_XOR).i32(12).op(OP_I32_ROTL).tee(ib);
  // a += b; d = rotl(d ^ a, 8)
  a.get(ia).op(OP_I32_ADD).tee(ia).get(id).op(OP_I32_XOR).i32(8).op(OP_I32_ROTL).tee(id);
  // c += d; b = rotl(b ^ c, 7)
  a.get(ic).op(OP_I32_ADD).tee(ic).get(ib).op(OP_I32_XOR).i32(7).op(OP_I32_ROTL).set(ib);
}

function emitChaChaDoubleRound(a: Asm, xBase: number): void {
  // Column rounds
  emitChaChaQuarterRound(a, xBase + 0, xBase + 4, xBase + 8, xBase + 12);
  emitChaChaQuarterRound(a, xBase + 1, xBase + 5, xBase + 9, xBase + 13);
  emitChaChaQuarterRound(a, xBase + 2, xBase + 6, xBase + 10, xBase + 14);
  emitChaChaQuarterRound(a, xBase + 3, xBase + 7, xBase + 11, xBase + 15);
  // Diagonal rounds
  emitChaChaQuarterRound(a, xBase + 0, xBase + 5, xBase + 10, xBase + 15);
  emitChaChaQuarterRound(a, xBase + 1, xBase + 6, xBase + 11, xBase + 12);
  emitChaChaQuarterRound(a, xBase + 2, xBase + 7, xBase + 8, xBase + 13);
  emitChaChaQuarterRound(a, xBase + 3, xBase + 4, xBase + 9, xBase + 14);
}

function emitChaCha20Rounds(a: Asm, xBase: number, rLocal: number): void {
  a.i32(5).set(rLocal);
  a.loop();
  emitChaChaDoubleRound(a, xBase);
  emitChaChaDoubleRound(a, xBase);
  a.get(rLocal).i32(1).op(OP_I32_SUB).tee(rLocal).brIf(0);
  a.op(OP_END);
}

/**
 * Func 0: `chacha20_block(counter: i32, outPtr: i32)`
 * Generates one 64-byte ChaCha20 keystream block at `outPtr` from KEY_OFF & NONCE_OFF.
 */
function buildChaChaBlockFunc(): number[] {
  const a = new Asm();
  // params: 0=counter, 1=outPtr
  // locals (28 i32): k0..k7 (2..9), n0..n2 (10..12), x0..x15 (13..28), r (29)
  const K = 2;
  const N = 10;
  const X = 13;
  const R = 29;
  const C = [0x61707865, 0x3320646e, 0x79622d32, 0x6b206574];

  for (let i = 0; i < 8; i += 1) a.i32(KEY_OFF).load32(i * 4, 2).set(K + i);
  for (let i = 0; i < 3; i += 1) a.i32(NONCE_OFF).load32(i * 4, 2).set(N + i);

  for (let i = 0; i < 4; i += 1) a.i32(C[i]!).set(X + i);
  for (let i = 0; i < 8; i += 1) a.get(K + i).set(X + 4 + i);
  a.get(0).set(X + 12);
  for (let i = 0; i < 3; i += 1) a.get(N + i).set(X + 13 + i);

  emitChaCha20Rounds(a, X, R);

  for (let i = 0; i < 4; i += 1) a.get(1).get(X + i).i32(C[i]!).op(OP_I32_ADD).store32(i * 4, 2);
  for (let i = 0; i < 8; i += 1) a.get(1).get(X + 4 + i).get(K + i).op(OP_I32_ADD).store32((4 + i) * 4, 2);
  a.get(1).get(X + 12).get(0).op(OP_I32_ADD).store32(48, 2);
  for (let i = 0; i < 3; i += 1) a.get(1).get(X + 13 + i).get(N + i).op(OP_I32_ADD).store32((13 + i) * 4, 2);

  return encodeFuncBody([[28, TYPE_I32]], a.b);
}

/**
 * Func 1: `chacha20_xor(dataPtr: i32, len: i32)`
 * XORs `[dataPtr, dataPtr + len)` in-place with ChaCha20 keystream starting at counter = 1.
 */
function buildChaChaXorFunc(): number[] {
  const a = new Asm();
  // params: 0=dataPtr, 1=len
  // locals (32 i32):
  //   k0..k7 (2..9), n0..n2 (10..12), x0..x15 (13..28),
  //   r (29), counter (30), ptr (31), fullEnd (32), i (33)
  const K = 2;
  const N = 10;
  const X = 13;
  const R = 29;
  const CTR = 30;
  const PTR = 31;
  const FULL_END = 32;
  const IDX = 33;
  const C = [0x61707865, 0x3320646e, 0x79622d32, 0x6b206574];

  for (let i = 0; i < 8; i += 1) a.i32(KEY_OFF).load32(i * 4, 2).set(K + i);
  for (let i = 0; i < 3; i += 1) a.i32(NONCE_OFF).load32(i * 4, 2).set(N + i);

  a.i32(1).set(CTR);
  a.get(0).set(PTR);
  // fullEnd = dataPtr + (len & ~63)
  a.get(0).get(1).i32(-64).op(OP_I32_AND).op(OP_I32_ADD).set(FULL_END);

  a.block().loop();
  a.get(PTR).get(FULL_END).op(OP_I32_GE_U).brIf(1);

  for (let i = 0; i < 4; i += 1) a.i32(C[i]!).set(X + i);
  for (let i = 0; i < 8; i += 1) a.get(K + i).set(X + 4 + i);
  a.get(CTR).set(X + 12);
  for (let i = 0; i < 3; i += 1) a.get(N + i).set(X + 13 + i);

  emitChaCha20Rounds(a, X, R);

  for (let i = 0; i < 4; i += 1) {
    a.get(PTR).get(PTR).load32(i * 4, 2).get(X + i).i32(C[i]!).op(OP_I32_ADD).op(OP_I32_XOR).store32(i * 4, 2);
  }
  for (let i = 0; i < 8; i += 1) {
    a.get(PTR).get(PTR).load32((4 + i) * 4, 2).get(X + 4 + i).get(K + i).op(OP_I32_ADD).op(OP_I32_XOR).store32((4 + i) * 4, 2);
  }
  a.get(PTR).get(PTR).load32(48, 2).get(X + 12).get(CTR).op(OP_I32_ADD).op(OP_I32_XOR).store32(48, 2);
  for (let i = 0; i < 3; i += 1) {
    a.get(PTR).get(PTR).load32((13 + i) * 4, 2).get(X + 13 + i).get(N + i).op(OP_I32_ADD).op(OP_I32_XOR).store32((13 + i) * 4, 2);
  }

  a.get(CTR).i32(1).op(OP_I32_ADD).set(CTR);
  a.get(PTR).i32(64).op(OP_I32_ADD).set(PTR);
  a.br(0);
  a.op(OP_END).op(OP_END);

  // Remaining tail bytes (< 64)
  a.get(1).i32(63).op(OP_I32_AND).tee(IDX);
  a.ifVoid();
  a.get(CTR).i32(BLOCK0_OFF).call(0);
  // reuse FULL_END as loop cursor j = 0; while j < rem
  a.i32(0).set(FULL_END);
  a.block().loop();
  a.get(FULL_END).get(IDX).op(OP_I32_GE_U).brIf(1);
  // mem[ptr + j] ^= mem[BLOCK0_OFF + j]
  a.get(PTR).get(FULL_END).op(OP_I32_ADD)
    .get(PTR).get(FULL_END).op(OP_I32_ADD).load8u(0)
    .i32(BLOCK0_OFF).get(FULL_END).op(OP_I32_ADD).load8u(0)
    .op(OP_I32_XOR)
    .store8(0);
  a.get(FULL_END).i32(1).op(OP_I32_ADD).set(FULL_END);
  a.br(0);
  a.op(OP_END).op(OP_END);
  a.op(OP_END);

  return encodeFuncBody([[32, TYPE_I32]], a.b);
}

/**
 * Emits one 16-byte AEAD Poly1305 block accumulation + multiply-reduce step in native 64-bit i64.
 * Expects block bytes at linear memory `ptrLocal` (16 bytes, already zero-padded if tail).
 */
function emitPolyBlockMul(
  a: Asm,
  ptrExpr: () => void,
  baseOff: number,
  H: number,
  R: number,
  S: number,
  W: number,
  D: number,
  C: number,
): void {
  // Load 16 bytes as two aligned 64-bit little-endian words (W+0 = lo64, W+1 = hi64)
  ptrExpr();
  a.load64(baseOff, 3).set(W + 0);
  ptrExpr();
  a.load64(baseOff + 8, 3).set(W + 1);

  // h0 += lo64 & 0x3ffffff
  a.get(H + 0).get(W + 0).i64(0x3ffffffn).op(OP_I64_AND).op(OP_I64_ADD).set(H + 0);
  // h1 += (lo64 >> 26) & 0x3ffffff
  a.get(H + 1).get(W + 0).i64(26n).op(OP_I64_SHR_U).i64(0x3ffffffn).op(OP_I64_AND).op(OP_I64_ADD).set(H + 1);
  // h2 += ((lo64 >> 52) | (hi64 << 12)) & 0x3ffffff
  a.get(H + 2)
    .get(W + 0).i64(52n).op(OP_I64_SHR_U)
    .get(W + 1).i64(12n).op(OP_I64_SHL)
    .op(OP_I64_OR).i64(0x3ffffffn).op(OP_I64_AND)
    .op(OP_I64_ADD).set(H + 2);
  // h3 += (hi64 >> 14) & 0x3ffffff
  a.get(H + 3).get(W + 1).i64(14n).op(OP_I64_SHR_U).i64(0x3ffffffn).op(OP_I64_AND).op(OP_I64_ADD).set(H + 3);
  // h4 += (hi64 >> 40) | 0x01000000
  a.get(H + 4).get(W + 1).i64(40n).op(OP_I64_SHR_U).i64(0x01000000n).op(OP_I64_OR).op(OP_I64_ADD).set(H + 4);

  // 5x5 limb multiplication mod (2^130 - 5) using hardware i64.mul:
  // d0 = h0*r0 + h1*s4 + h2*s3 + h3*s2 + h4*s1
  const terms: Array<Array<[number, number]>> = [
    [[H + 0, R + 0], [H + 1, S + 3], [H + 2, S + 2], [H + 3, S + 1], [H + 4, S + 0]],
    [[H + 0, R + 1], [H + 1, R + 0], [H + 2, S + 3], [H + 3, S + 2], [H + 4, S + 1]],
    [[H + 0, R + 2], [H + 1, R + 1], [H + 2, R + 0], [H + 3, S + 3], [H + 4, S + 2]],
    [[H + 0, R + 3], [H + 1, R + 2], [H + 2, R + 1], [H + 3, R + 0], [H + 4, S + 3]],
    [[H + 0, R + 4], [H + 1, R + 3], [H + 2, R + 2], [H + 3, R + 1], [H + 4, R + 0]],
  ];
  for (let i = 0; i < 5; i += 1) {
    const row = terms[i]!;
    a.get(row[0]![0]).get(row[0]![1]).op(OP_I64_MUL);
    for (let j = 1; j < 5; j += 1) {
      a.get(row[j]![0]).get(row[j]![1]).op(OP_I64_MUL).op(OP_I64_ADD);
    }
    a.set(D + i);
  }

  // Partial carry chain: d0 -> d1 -> d2 -> d3 -> d4 -> h0 -> h1
  a.get(D + 0).i64(26n).op(OP_I64_SHR_U).set(C);
  a.get(D + 0).i64(0x3ffffffn).op(OP_I64_AND).set(H + 0);

  a.get(D + 1).get(C).op(OP_I64_ADD).tee(D + 1).i64(26n).op(OP_I64_SHR_U).set(C);
  a.get(D + 1).i64(0x3ffffffn).op(OP_I64_AND).set(H + 1);

  a.get(D + 2).get(C).op(OP_I64_ADD).tee(D + 2).i64(26n).op(OP_I64_SHR_U).set(C);
  a.get(D + 2).i64(0x3ffffffn).op(OP_I64_AND).set(H + 2);

  a.get(D + 3).get(C).op(OP_I64_ADD).tee(D + 3).i64(26n).op(OP_I64_SHR_U).set(C);
  a.get(D + 3).i64(0x3ffffffn).op(OP_I64_AND).set(H + 3);

  a.get(D + 4).get(C).op(OP_I64_ADD).tee(D + 4).i64(26n).op(OP_I64_SHR_U).set(C);
  a.get(D + 4).i64(0x3ffffffn).op(OP_I64_AND).set(H + 4);

  a.get(H + 0).get(C).i64(5n).op(OP_I64_MUL).op(OP_I64_ADD).tee(H + 0).i64(26n).op(OP_I64_SHR_U).set(C);
  a.get(H + 0).i64(0x3ffffffn).op(OP_I64_AND).set(H + 0);
  a.get(H + 1).get(C).op(OP_I64_ADD).set(H + 1);
}

/**
 * Func 2: `poly1305_aead(ctPtr: i32, ctLen: i32, tagOutPtr: i32)`
 * Computes RFC 8439 empty-AAD Poly1305 tag using OTK at `BLOCK0_OFF` into `tagOutPtr`.
 */
function buildPoly1305AeadFunc(): number[] {
  const a = new Asm();
  // params (3 i32): 0=ctPtr, 1=ctLen, 2=tagOutPtr
  // i32 locals (4): 3=ptr, 4=fullEnd, 5=rem, 6=j
  // i64 locals (24):
  //   H: 7..11 (h0..h4)
  //   R: 12..16 (r0..r4)
  //   S: 17..20 (s1..s4 = r1..r4 * 5)
  //   W: 21..24 (w0..w3)
  //   D: 25..29 (d0..d4, also reused for g0..g4 & final sums)
  //   C: 30 (carry/mask)
  const PTR = 3;
  const FULL_END = 4;
  const REM = 5;
  const J = 6;
  const H = 7;
  const R = 12;
  const S = 17;
  const W = 21;
  const D = 25;
  const C = 30;

  // Clamp r = OTK[0..16] into W[0..3]
  a.i32(BLOCK0_OFF).load64u32(0, 2).i64(0x0fffffffn).op(OP_I64_AND).set(W + 0);
  a.i32(BLOCK0_OFF).load64u32(4, 2).i64(0x0ffffffcn).op(OP_I64_AND).set(W + 1);
  a.i32(BLOCK0_OFF).load64u32(8, 2).i64(0x0ffffffcn).op(OP_I64_AND).set(W + 2);
  a.i32(BLOCK0_OFF).load64u32(12, 2).i64(0x0ffffffcn).op(OP_I64_AND).set(W + 3);

  // Split r into 5x26-bit limbs
  a.get(W + 0).i64(0x3ffffffn).op(OP_I64_AND).set(R + 0);
  a.get(W + 0).i64(26n).op(OP_I64_SHR_U).get(W + 1).i64(6n).op(OP_I64_SHL).op(OP_I64_OR).i64(0x3ffffffn).op(OP_I64_AND).set(R + 1);
  a.get(W + 1).i64(20n).op(OP_I64_SHR_U).get(W + 2).i64(12n).op(OP_I64_SHL).op(OP_I64_OR).i64(0x3ffffffn).op(OP_I64_AND).set(R + 2);
  a.get(W + 2).i64(14n).op(OP_I64_SHR_U).get(W + 3).i64(18n).op(OP_I64_SHL).op(OP_I64_OR).i64(0x3ffffffn).op(OP_I64_AND).set(R + 3);
  a.get(W + 3).i64(8n).op(OP_I64_SHR_U).i64(0x3ffffffn).op(OP_I64_AND).set(R + 4);

  for (let i = 0; i < 4; i += 1) {
    a.get(R + 1 + i).i64(5n).op(OP_I64_MUL).set(S + i);
  }
  for (let i = 0; i < 5; i += 1) a.i64(0n).set(H + i);

  // Unrolled 4x16 = 64-byte full ciphertext blocks
  a.get(0).set(PTR);
  a.get(0).get(1).i32(-64).op(OP_I32_AND).op(OP_I32_ADD).set(FULL_END);
  a.block().loop();
  a.get(PTR).get(FULL_END).op(OP_I32_GE_U).brIf(1);
  emitPolyBlockMul(a, () => { a.get(PTR); }, 0, H, R, S, W, D, C);
  emitPolyBlockMul(a, () => { a.get(PTR); }, 16, H, R, S, W, D, C);
  emitPolyBlockMul(a, () => { a.get(PTR); }, 32, H, R, S, W, D, C);
  emitPolyBlockMul(a, () => { a.get(PTR); }, 48, H, R, S, W, D, C);
  a.get(PTR).i32(64).op(OP_I32_ADD).set(PTR);
  a.br(0);
  a.op(OP_END).op(OP_END);

  // Remaining full 16-byte ciphertext blocks (0..3)
  a.get(0).get(1).i32(-16).op(OP_I32_AND).op(OP_I32_ADD).set(FULL_END);
  a.block().loop();
  a.get(PTR).get(FULL_END).op(OP_I32_GE_U).brIf(1);
  emitPolyBlockMul(a, () => { a.get(PTR); }, 0, H, R, S, W, D, C);
  a.get(PTR).i32(16).op(OP_I32_ADD).set(PTR);
  a.br(0);
  a.op(OP_END).op(OP_END);

  // Optional zero-padded tail ciphertext block (AEAD pads to 16 bytes)
  a.get(1).i32(15).op(OP_I32_AND).tee(REM);
  a.ifVoid();
  for (let i = 0; i < 4; i += 1) a.i32(TAIL_OFF).i32(0).store32(i * 4, 2);
  a.i32(0).set(J);
  a.block().loop();
  a.get(J).get(REM).op(OP_I32_GE_U).brIf(1);
  a.i32(TAIL_OFF).get(J).op(OP_I32_ADD).get(PTR).get(J).op(OP_I32_ADD).load8u(0).store8(0);
  a.get(J).i32(1).op(OP_I32_ADD).set(J);
  a.br(0);
  a.op(OP_END).op(OP_END);
  emitPolyBlockMul(a, () => { a.i32(TAIL_OFF); }, 0, H, R, S, W, D, C);
  a.op(OP_END);

  // AEAD footer: le64(0) || le64(ctLen) written into TAIL_OFF
  a.i32(TAIL_OFF).i32(0).store32(0, 2);
  a.i32(TAIL_OFF).i32(0).store32(4, 2);
  a.i32(TAIL_OFF).get(1).store32(8, 2);
  a.i32(TAIL_OFF).i32(0).store32(12, 2);
  emitPolyBlockMul(a, () => { a.i32(TAIL_OFF); }, 0, H, R, S, W, D, C);

  // Final full carry: h1 -> h2 -> h3 -> h4 -> h0 -> h1
  a.get(H + 1).i64(26n).op(OP_I64_SHR_U).set(C); a.get(H + 1).i64(0x3ffffffn).op(OP_I64_AND).set(H + 1);
  a.get(H + 2).get(C).op(OP_I64_ADD).tee(H + 2).i64(26n).op(OP_I64_SHR_U).set(C); a.get(H + 2).i64(0x3ffffffn).op(OP_I64_AND).set(H + 2);
  a.get(H + 3).get(C).op(OP_I64_ADD).tee(H + 3).i64(26n).op(OP_I64_SHR_U).set(C); a.get(H + 3).i64(0x3ffffffn).op(OP_I64_AND).set(H + 3);
  a.get(H + 4).get(C).op(OP_I64_ADD).tee(H + 4).i64(26n).op(OP_I64_SHR_U).set(C); a.get(H + 4).i64(0x3ffffffn).op(OP_I64_AND).set(H + 4);
  a.get(H + 0).get(C).i64(5n).op(OP_I64_MUL).op(OP_I64_ADD).tee(H + 0).i64(26n).op(OP_I64_SHR_U).set(C); a.get(H + 0).i64(0x3ffffffn).op(OP_I64_AND).set(H + 0);
  a.get(H + 1).get(C).op(OP_I64_ADD).set(H + 1);

  // Conditional subtraction of p = 2^130 - 5: g = h + 5 - 2^130
  a.get(H + 0).i64(5n).op(OP_I64_ADD).tee(D + 0).i64(26n).op(OP_I64_SHR_U).set(C); a.get(D + 0).i64(0x3ffffffn).op(OP_I64_AND).set(D + 0);
  a.get(H + 1).get(C).op(OP_I64_ADD).tee(D + 1).i64(26n).op(OP_I64_SHR_U).set(C); a.get(D + 1).i64(0x3ffffffn).op(OP_I64_AND).set(D + 1);
  a.get(H + 2).get(C).op(OP_I64_ADD).tee(D + 2).i64(26n).op(OP_I64_SHR_U).set(C); a.get(D + 2).i64(0x3ffffffn).op(OP_I64_AND).set(D + 2);
  a.get(H + 3).get(C).op(OP_I64_ADD).tee(D + 3).i64(26n).op(OP_I64_SHR_U).set(C); a.get(D + 3).i64(0x3ffffffn).op(OP_I64_AND).set(D + 3);
  a.get(H + 4).get(C).op(OP_I64_ADD).i64(0x04000000n).op(OP_I64_SUB).set(D + 4);

  // mask = (g4 >> 63) - 1  (all 1s if g4 >= 0 i.e. h >= p, else 0)
  a.get(D + 4).i64(63n).op(OP_I64_SHR_U).i64(1n).op(OP_I64_SUB).set(C);
  // Select h = (h & ~mask) | (g & mask); note ~mask = mask ^ -1n
  for (let i = 0; i < 4; i += 1) {
    a.get(H + i).get(C).i64(-1n).op(OP_I64_XOR).op(OP_I64_AND)
      .get(D + i).get(C).op(OP_I64_AND)
      .op(OP_I64_OR).set(H + i);
  }
  a.get(H + 4).get(C).i64(-1n).op(OP_I64_XOR).op(OP_I64_AND)
    .get(D + 4).i64(0x3ffffffn).op(OP_I64_AND).get(C).op(OP_I64_AND)
    .op(OP_I64_OR).set(H + 4);

  // Pack lowest 128 bits into 4 u32 words (in u64) and add s = OTK[16..32]
  a.get(H + 0).get(H + 1).i64(26n).op(OP_I64_SHL).op(OP_I64_OR).i64(0xffffffffn).op(OP_I64_AND)
    .i32(BLOCK0_OFF).load64u32(16, 2).op(OP_I64_ADD).tee(D + 0);
  a.i64(32n).op(OP_I64_SHR_U).set(C);

  a.get(H + 1).i64(6n).op(OP_I64_SHR_U).get(H + 2).i64(20n).op(OP_I64_SHL).op(OP_I64_OR).i64(0xffffffffn).op(OP_I64_AND)
    .i32(BLOCK0_OFF).load64u32(20, 2).op(OP_I64_ADD).get(C).op(OP_I64_ADD).tee(D + 1);
  a.i64(32n).op(OP_I64_SHR_U).set(C);

  a.get(H + 2).i64(12n).op(OP_I64_SHR_U).get(H + 3).i64(14n).op(OP_I64_SHL).op(OP_I64_OR).i64(0xffffffffn).op(OP_I64_AND)
    .i32(BLOCK0_OFF).load64u32(24, 2).op(OP_I64_ADD).get(C).op(OP_I64_ADD).tee(D + 2);
  a.i64(32n).op(OP_I64_SHR_U).set(C);

  a.get(H + 3).i64(18n).op(OP_I64_SHR_U).get(H + 4).i64(8n).op(OP_I64_SHL).op(OP_I64_OR).i64(0xffffffffn).op(OP_I64_AND)
    .i32(BLOCK0_OFF).load64u32(28, 2).op(OP_I64_ADD).get(C).op(OP_I64_ADD).set(D + 3);

  // Store 16-byte tag
  for (let i = 0; i < 4; i += 1) {
    a.get(2).get(D + i).op(OP_I32_WRAP_I64).store32(i * 4, 0);
  }

  return encodeFuncBody([[4, TYPE_I32], [24, TYPE_I64]], a.b);
}

/**
 * Func 3: `seal(len: i32)`
 * Encrypts `[DATA_OFF, DATA_OFF + len)` in place and writes 16-byte tag at `DATA_OFF + len`.
 */
function buildSealFunc(): number[] {
  const a = new Asm();
  // param: 0=len
  // 1. Encrypt payload in place with counter >= 1
  a.i32(DATA_OFF).get(0).call(1);
  // 2. Generate OTK block 0 into BLOCK0_OFF (done after xor because xor tail may reuse BLOCK0_OFF)
  a.i32(0).i32(BLOCK0_OFF).call(0);
  // 3. Compute tag into DATA_OFF + len
  a.i32(DATA_OFF).get(0).i32(DATA_OFF).get(0).op(OP_I32_ADD).call(2);
  return encodeFuncBody([], a.b);
}

/**
 * Func 4: `open(ctLen: i32) -> i32`
 * Verifies 16-byte tag at `DATA_OFF + ctLen` in constant time; if valid, decrypts `[DATA_OFF, DATA_OFF + ctLen)` in place and returns 1, else 0.
 */
function buildOpenFunc(): number[] {
  const a = new Asm();
  // param: 0=ctLen; local: 1=diff (i32), 2=tagPtr (i32)
  // 1. Generate OTK block 0
  a.i32(0).i32(BLOCK0_OFF).call(0);
  // 2. Compute expected tag into TAG_OFF
  a.i32(DATA_OFF).get(0).i32(TAG_OFF).call(2);
  // 3. Constant-time 16-byte compare against DATA_OFF + ctLen
  a.i32(DATA_OFF).get(0).op(OP_I32_ADD).set(2);
  a.i32(0).set(1);
  for (let i = 0; i < 4; i += 1) {
    a.get(1)
      .i32(TAG_OFF).load32(i * 4, 2)
      .get(2).load32(i * 4, 0)
      .op(OP_I32_XOR)
      .op(OP_I32_OR)
      .set(1);
  }
  a.get(1).op(OP_I32_EQZ);
  a.b.push(OP_IF, TYPE_I32);
  a.i32(DATA_OFF).get(0).call(1);
  a.i32(1);
  a.op(OP_ELSE);
  a.i32(0);
  a.op(OP_END);
  return encodeFuncBody([[2, TYPE_I32]], a.b);
}

function emitSimdQuarterRound(a: Asm, ia: number, ib: number, ic: number, id: number): void {
  const rotlV128 = (v: number, r: number) => {
    a.get(v).i32(r).simd(SIMD_I32X4_SHL).get(v).i32(32 - r).simd(SIMD_I32X4_SHR_U).simd(SIMD_V128_OR).set(v);
  };
  a.get(ia).get(ib).simd(SIMD_I32X4_ADD).tee(ia).get(id).simd(SIMD_V128_XOR).set(id);
  rotlV128(id, 16);
  a.get(ic).get(id).simd(SIMD_I32X4_ADD).tee(ic).get(ib).simd(SIMD_V128_XOR).set(ib);
  rotlV128(ib, 12);
  a.get(ia).get(ib).simd(SIMD_I32X4_ADD).tee(ia).get(id).simd(SIMD_V128_XOR).set(id);
  rotlV128(id, 8);
  a.get(ic).get(id).simd(SIMD_I32X4_ADD).tee(ic).get(ib).simd(SIMD_V128_XOR).set(ib);
  rotlV128(ib, 7);
}

const SHUF_LO_INTERLEAVE = [0, 1, 2, 3, 16, 17, 18, 19, 4, 5, 6, 7, 20, 21, 22, 23] as const;
const SHUF_HI_INTERLEAVE = [8, 9, 10, 11, 24, 25, 26, 27, 12, 13, 14, 15, 28, 29, 30, 31] as const;
const SHUF_LO_HALVES = [0, 1, 2, 3, 4, 5, 6, 7, 16, 17, 18, 19, 20, 21, 22, 23] as const;
const SHUF_HI_HALVES = [8, 9, 10, 11, 12, 13, 14, 15, 24, 25, 26, 27, 28, 29, 30, 31] as const;

/**
 * Func 1 (SIMD128 variant): `chacha20_xor(dataPtr: i32, len: i32)`
 * Runs 4 consecutive ChaCha20 blocks (256 bytes) in parallel via WASM SIMD128 `i32x4`,
 * falling through to scalar 64-byte blocks and tail bytes.
 */
function buildChaChaXorSimdFunc(): number[] {
  const a = new Asm();
  // params: 0=dataPtr, 1=len
  // i32 locals (33): k0..k7 (2..9), n0..n2 (10..12), x0..x15 (13..28), r (29), counter (30), ptr (31), fullEnd (32), idx (33), simdEnd (34)
  // v128 locals (33):
  //   V_INIT (35..50): 16 initial splatted state vectors (V_INIT+12 is base counter vector [0,1,2,3])
  //   V_X    (51..66): 16 working state vectors
  //   V_T    (67):     temp / transpose scratch (67..70 = 4 scratch v128s, wait: let's allocate 36 v128s: 35..70)
  const K = 2;
  const N = 10;
  const X = 13;
  const R = 29;
  const CTR = 30;
  const PTR = 31;
  const FULL_END = 32;
  const IDX = 33;
  const SIMD_END = 34;

  const VI = 35; // 35..50 (16)
  const VX = 51; // 51..66 (16)
  const VT = 67; // 67..70 (4 transpose temporaries)
  const VSTEP = 71; // constant [0,1,2,3]

  const C = [0x61707865, 0x3320646e, 0x79622d32, 0x6b206574];

  for (let i = 0; i < 8; i += 1) a.i32(KEY_OFF).load32(i * 4, 2).set(K + i);
  for (let i = 0; i < 3; i += 1) a.i32(NONCE_OFF).load32(i * 4, 2).set(N + i);

  a.i32(1).set(CTR);
  a.get(0).set(PTR);

  // 256-byte (4-block) SIMD128 main loop
  a.get(0).get(1).i32(-256).op(OP_I32_AND).op(OP_I32_ADD).set(SIMD_END);
  a.get(PTR).get(SIMD_END).op(OP_I32_LT_U);
  a.ifVoid();
  for (let i = 0; i < 4; i += 1) a.i32(C[i]!).simd(SIMD_I32X4_SPLAT).set(VI + i);
  for (let i = 0; i < 8; i += 1) a.get(K + i).simd(SIMD_I32X4_SPLAT).set(VI + 4 + i);
  for (let i = 0; i < 3; i += 1) a.get(N + i).simd(SIMD_I32X4_SPLAT).set(VI + 13 + i);
  a.v128ConstI32x4(0, 1, 2, 3).set(VSTEP);

  a.block().loop();
  a.get(PTR).get(SIMD_END).op(OP_I32_GE_U).brIf(1);

  // Set counter vector VI+12 = splat(CTR) + [0,1,2,3]
  a.get(CTR).simd(SIMD_I32X4_SPLAT).get(VSTEP).simd(SIMD_I32X4_ADD).set(VI + 12);
  for (let i = 0; i < 16; i += 1) a.get(VI + i).set(VX + i);

  a.i32(5).set(R);
  a.loop();
  for (let d = 0; d < 2; d += 1) {
    emitSimdQuarterRound(a, VX + 0, VX + 4, VX + 8, VX + 12);
    emitSimdQuarterRound(a, VX + 1, VX + 5, VX + 9, VX + 13);
    emitSimdQuarterRound(a, VX + 2, VX + 6, VX + 10, VX + 14);
    emitSimdQuarterRound(a, VX + 3, VX + 7, VX + 11, VX + 15);
    emitSimdQuarterRound(a, VX + 0, VX + 5, VX + 10, VX + 15);
    emitSimdQuarterRound(a, VX + 1, VX + 6, VX + 11, VX + 12);
    emitSimdQuarterRound(a, VX + 2, VX + 7, VX + 8, VX + 13);
    emitSimdQuarterRound(a, VX + 3, VX + 4, VX + 9, VX + 14);
  }
  a.get(R).i32(1).op(OP_I32_SUB).tee(R).brIf(0);
  a.op(OP_END);

  // Add initial state
  for (let i = 0; i < 16; i += 1) {
    a.get(VX + i).get(VI + i).simd(SIMD_I32X4_ADD).set(VX + i);
  }

  // Transpose 4 rows of 4 vectors (row = 0..3) and XOR into 4 consecutive 64-byte blocks
  for (let row = 0; row < 4; row += 1) {
    const r0 = VX + row * 4;
    const r1 = r0 + 1;
    const r2 = r0 + 2;
    const r3 = r0 + 3;
    const rowOff = row * 16;
    a.get(r0).get(r1).i8x16Shuffle(SHUF_LO_INTERLEAVE).set(VT + 0);
    a.get(r2).get(r3).i8x16Shuffle(SHUF_LO_INTERLEAVE).set(VT + 1);
    a.get(r0).get(r1).i8x16Shuffle(SHUF_HI_INTERLEAVE).set(VT + 2);
    a.get(r2).get(r3).i8x16Shuffle(SHUF_HI_INTERLEAVE).set(VT + 3);

    // Block 0 (+0)
    a.get(PTR).get(PTR).v128Load(rowOff, 4).get(VT + 0).get(VT + 1).i8x16Shuffle(SHUF_LO_HALVES).simd(SIMD_V128_XOR).v128Store(rowOff, 4);
    // Block 1 (+64)
    a.get(PTR).get(PTR).v128Load(64 + rowOff, 4).get(VT + 0).get(VT + 1).i8x16Shuffle(SHUF_HI_HALVES).simd(SIMD_V128_XOR).v128Store(64 + rowOff, 4);
    // Block 2 (+128)
    a.get(PTR).get(PTR).v128Load(128 + rowOff, 4).get(VT + 2).get(VT + 3).i8x16Shuffle(SHUF_LO_HALVES).simd(SIMD_V128_XOR).v128Store(128 + rowOff, 4);
    // Block 3 (+192)
    a.get(PTR).get(PTR).v128Load(192 + rowOff, 4).get(VT + 2).get(VT + 3).i8x16Shuffle(SHUF_HI_HALVES).simd(SIMD_V128_XOR).v128Store(192 + rowOff, 4);
  }

  a.get(CTR).i32(4).op(OP_I32_ADD).set(CTR);
  a.get(PTR).i32(256).op(OP_I32_ADD).set(PTR);
  a.br(0);
  a.op(OP_END).op(OP_END);
  a.op(OP_END);

  // Remaining full 64-byte scalar blocks (0..3)
  a.get(0).get(1).i32(-64).op(OP_I32_AND).op(OP_I32_ADD).set(FULL_END);
  a.block().loop();
  a.get(PTR).get(FULL_END).op(OP_I32_GE_U).brIf(1);

  for (let i = 0; i < 4; i += 1) a.i32(C[i]!).set(X + i);
  for (let i = 0; i < 8; i += 1) a.get(K + i).set(X + 4 + i);
  a.get(CTR).set(X + 12);
  for (let i = 0; i < 3; i += 1) a.get(N + i).set(X + 13 + i);
  emitChaCha20Rounds(a, X, R);

  for (let i = 0; i < 4; i += 1) {
    a.get(PTR).get(PTR).load32(i * 4, 2).get(X + i).i32(C[i]!).op(OP_I32_ADD).op(OP_I32_XOR).store32(i * 4, 2);
  }
  for (let i = 0; i < 8; i += 1) {
    a.get(PTR).get(PTR).load32((4 + i) * 4, 2).get(X + 4 + i).get(K + i).op(OP_I32_ADD).op(OP_I32_XOR).store32((4 + i) * 4, 2);
  }
  a.get(PTR).get(PTR).load32(48, 2).get(X + 12).get(CTR).op(OP_I32_ADD).op(OP_I32_XOR).store32(48, 2);
  for (let i = 0; i < 3; i += 1) {
    a.get(PTR).get(PTR).load32((13 + i) * 4, 2).get(X + 13 + i).get(N + i).op(OP_I32_ADD).op(OP_I32_XOR).store32((13 + i) * 4, 2);
  }
  a.get(CTR).i32(1).op(OP_I32_ADD).set(CTR);
  a.get(PTR).i32(64).op(OP_I32_ADD).set(PTR);
  a.br(0);
  a.op(OP_END).op(OP_END);

  // Remaining tail bytes (< 64)
  a.get(1).i32(63).op(OP_I32_AND).tee(IDX);
  a.ifVoid();
  a.get(CTR).i32(BLOCK0_OFF).call(0);
  a.i32(0).set(FULL_END);
  a.block().loop();
  a.get(FULL_END).get(IDX).op(OP_I32_GE_U).brIf(1);
  a.get(PTR).get(FULL_END).op(OP_I32_ADD)
    .get(PTR).get(FULL_END).op(OP_I32_ADD).load8u(0)
    .i32(BLOCK0_OFF).get(FULL_END).op(OP_I32_ADD).load8u(0)
    .op(OP_I32_XOR)
    .store8(0);
  a.get(FULL_END).i32(1).op(OP_I32_ADD).set(FULL_END);
  a.br(0);
  a.op(OP_END).op(OP_END);
  a.op(OP_END);

  return encodeFuncBody([[33, TYPE_I32], [37, TYPE_V128]], a.b);
}

function buildWasmBinary(useSimd: boolean): Uint8Array<ArrayBuffer> {
  // Types:
  //   0: (i32, i32) -> ()        [chacha20_block, chacha20_xor]
  //   1: (i32, i32, i32) -> ()   [poly1305_aead]
  //   2: (i32) -> ()             [seal]
  //   3: (i32) -> i32            [open]
  const typeSec = section(1, [
    4,
    0x60, 2, TYPE_I32, TYPE_I32, 0,
    0x60, 3, TYPE_I32, TYPE_I32, TYPE_I32, 0,
    0x60, 1, TYPE_I32, 0,
    0x60, 1, TYPE_I32, 1, TYPE_I32,
  ]);
  // Function section: 5 functions -> types [0, 0, 1, 2, 3]
  const funcSec = section(3, [5, 0, 0, 1, 2, 3]);
  // Memory section: 1 memory, initial 8 pages (512 KiB), growable
  const memSec = section(5, [1, 0x00, 8]);
  // Export section: memory, seal (fn 3), open (fn 4)
  const expBody: number[] = [3];
  expBody.push(...encodeStr("memory"), 0x02, 0);
  expBody.push(...encodeStr("seal"), 0x00, 3);
  expBody.push(...encodeStr("open"), 0x00, 4);
  const expSec = section(7, expBody);
  // Code section
  const codeBody: number[] = [5];
  codeBody.push(...buildChaChaBlockFunc());
  codeBody.push(...(useSimd ? buildChaChaXorSimdFunc() : buildChaChaXorFunc()));
  codeBody.push(...buildPoly1305AeadFunc());
  codeBody.push(...buildSealFunc());
  codeBody.push(...buildOpenFunc());
  const codeSec = section(10, codeBody);

  const bytes = [
    0x00, 0x61, 0x73, 0x6d, // \0asm
    0x01, 0x00, 0x00, 0x00, // version 1
    ...typeSec,
    ...funcSec,
    ...memSec,
    ...expSec,
    ...codeSec,
  ];
  return new Uint8Array(bytes);
}

interface WasmChaChaExports {
  memory: WebAssembly.Memory;
  seal(len: number): void;
  open(ctLen: number): number;
}

export interface WasmChaChaKernel {
  readonly maxFrameBytes: number;
  seal(key: Uint8Array, nonce: Uint8Array, plain: Uint8Array): Uint8Array;
  open(key: Uint8Array, nonce: Uint8Array, sealed: Uint8Array): Uint8Array | null;
}

let cachedKernel: WasmChaChaKernel | null | undefined;

export function getWasmChaChaKernel(): WasmChaChaKernel | null {
  if (cachedKernel !== undefined) return cachedKernel;
  try {
    if (typeof WebAssembly !== "object" || typeof WebAssembly.Module !== "function") {
      cachedKernel = null;
      return null;
    }
    let mod: WebAssembly.Module;
    try {
      mod = new WebAssembly.Module(buildWasmBinary(true));
    } catch {
      mod = new WebAssembly.Module(buildWasmBinary(false));
    }
    const inst = new WebAssembly.Instance(mod);
    const exp = inst.exports as unknown as WasmChaChaExports;
    let memView = new Uint8Array(exp.memory.buffer);

    const ensureCapacity = (neededBytes: number): Uint8Array => {
      if (neededBytes > memView.byteLength) {
        const extraPages = Math.ceil((neededBytes - memView.byteLength) / 65536);
        exp.memory.grow(extraPages);
        memView = new Uint8Array(exp.memory.buffer);
      }
      return memView;
    };

    // Guard against huge frames (> 64 MiB) growing the shared WASM heap unboundedly
    const MAX_WASM_FRAME_BYTES = 64 * 1024 * 1024;

    cachedKernel = {
      maxFrameBytes: MAX_WASM_FRAME_BYTES,
      seal(key, nonce, plain) {
        const mem = ensureCapacity(DATA_OFF + plain.length + 16);
        mem.set(key, KEY_OFF);
        mem.set(nonce, NONCE_OFF);
        mem.set(plain, DATA_OFF);
        exp.seal(plain.length);
        return mem.slice(DATA_OFF, DATA_OFF + plain.length + 16);
      },
      open(key, nonce, sealed) {
        const ctLen = sealed.length - 16;
        if (ctLen < 0) return null;
        const mem = ensureCapacity(DATA_OFF + sealed.length);
        mem.set(key, KEY_OFF);
        mem.set(nonce, NONCE_OFF);
        mem.set(sealed, DATA_OFF);
        if (exp.open(ctLen) !== 1) return null;
        return mem.slice(DATA_OFF, DATA_OFF + ctLen);
      },
    };
    return cachedKernel;
  } catch {
    cachedKernel = null;
    return null;
  }
}
