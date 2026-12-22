/**
 * End-to-End Encryption (E2EE) cryptographic kernel for Herdr Pocket Tea House.
 *
 * Standards implemented with zero external runtime dependencies (AGPL-3.0 compatible,
 * runs identically on Node 22+, Desktop WebView/Browser, HarmonyOS WebView, and Mobile Hermes):
 * - SHA-256 & SHA-512 (FIPS 180-4)
 * - HMAC-SHA256 (RFC 2104) & HKDF-SHA256 (RFC 5869)
 * - X25519 Diffie-Hellman key agreement (RFC 7748)
 * - Ed25519 digital signatures with canonical S < L verification (RFC 8032)
 * - AES-256-GCM authenticated encryption (FIPS 197 + NIST SP 800-38D), using
 *   WebCrypto `crypto.subtle` hardware acceleration when available and falling back
 *   transparently to bit-identical pure TypeScript AES-256-GCM on Hermes / non-HTTPS runtimes.
 */

export const TEA_AES_KEY_BYTES = 32;
export const TEA_AES_IV_BYTES = 12;
export const TEA_AES_TAG_BYTES = 16;
export const TEA_ED25519_SEED_BYTES = 32;
export const TEA_ED25519_PUBLIC_BYTES = 32;
export const TEA_ED25519_SIG_BYTES = 64;
export const TEA_X25519_KEY_BYTES = 32;
export const TEA_VAULT_SALT_BYTES = 16;
export const TEA_VAULT_SYNC_KEY_BYTES = 32;
/** Mandatory PBKDF2-HMAC-SHA256 work factor for sealing/opening multi-device key vaults. */
export const TEA_VAULT_PBKDF2_ITERATIONS = 100_000;
/** Domain separation tag for invite `#k=` fragment HMAC authentication. */
export const TEA_INVITE_AUTH_DOMAIN = "herdr-tea-invite-auth-v1";
export const TEA_SENDER_KEY_BYTES = 32;

const UTF8_ENC = typeof TextEncoder !== "undefined" ? new TextEncoder() : null;
const UTF8_DEC = typeof TextDecoder !== "undefined" ? new TextDecoder() : null;

export function teaUtf8Encode(text: string): Uint8Array {
  if (UTF8_ENC) return UTF8_ENC.encode(text);
  const out: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    let cp = text.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        cp = ((cp - 0xd800) << 10) + (next - 0xdc00) + 0x10000;
        i += 1;
      }
    }
    if (cp < 0x80) out.push(cp);
    else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    else out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
  }
  return new Uint8Array(out);
}

export function teaUtf8Decode(bytes: Uint8Array): string {
  if (UTF8_DEC) return UTF8_DEC.decode(bytes);
  let out = "";
  let i = 0;
  while (i < bytes.length) {
    const b0 = bytes[i++]!;
    if (b0 < 0x80) {
      out += String.fromCharCode(b0);
    } else if ((b0 & 0xe0) === 0xc0 && i < bytes.length) {
      const b1 = bytes[i++]!;
      out += String.fromCharCode(((b0 & 0x1f) << 6) | (b1 & 0x3f));
    } else if ((b0 & 0xf0) === 0xe0 && i + 1 < bytes.length) {
      const b1 = bytes[i++]!;
      const b2 = bytes[i++]!;
      out += String.fromCharCode(((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f));
    } else if ((b0 & 0xf8) === 0xf0 && i + 2 < bytes.length) {
      const b1 = bytes[i++]!;
      const b2 = bytes[i++]!;
      const b3 = bytes[i++]!;
      const cp = (((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f)) - 0x10000;
      out += String.fromCharCode(0xd800 | (cp >> 10), 0xdc00 | (cp & 0x3ff));
    }
  }
  return out;
}

export function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

const B64URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const B64URL_LOOKUP = new Int16Array(128).fill(-1);
for (let i = 0; i < B64URL_ALPHABET.length; i += 1) {
  B64URL_LOOKUP[B64URL_ALPHABET.charCodeAt(i)] = i;
}
B64URL_LOOKUP["+".charCodeAt(0)] = 62;
B64URL_LOOKUP["/".charCodeAt(0)] = 63;

export function bytesToBase64Url(bytes: Uint8Array): string {
  let out = "";
  const len = bytes.length;
  let i = 0;
  while (i + 2 < len) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
    out +=
      B64URL_ALPHABET[(n >>> 18) & 63]! +
      B64URL_ALPHABET[(n >>> 12) & 63]! +
      B64URL_ALPHABET[(n >>> 6) & 63]! +
      B64URL_ALPHABET[n & 63]!;
    i += 3;
  }
  if (i < len) {
    const b0 = bytes[i]!;
    if (i + 1 < len) {
      const b1 = bytes[i + 1]!;
      const n = (b0 << 16) | (b1 << 8);
      out += B64URL_ALPHABET[(n >>> 18) & 63]! + B64URL_ALPHABET[(n >>> 12) & 63]! + B64URL_ALPHABET[(n >>> 6) & 63]!;
    } else {
      const n = b0 << 16;
      out += B64URL_ALPHABET[(n >>> 18) & 63]! + B64URL_ALPHABET[(n >>> 12) & 63]!;
    }
  }
  return out;
}

export function base64UrlToBytes(str: string): Uint8Array {
  const clean = str.replace(/=+$/g, "");
  const len = clean.length;
  if (len % 4 === 1) throw new RangeError("Invalid base64url length");
  const outLen = (len * 3) >>> 2;
  const out = new Uint8Array(outLen);
  let p = 0;
  let i = 0;
  while (i < len) {
    const c0 = clean.charCodeAt(i++);
    const c1 = clean.charCodeAt(i++);
    const v0 = c0 < 128 ? B64URL_LOOKUP[c0]! : -1;
    const v1 = c1 < 128 ? B64URL_LOOKUP[c1]! : -1;
    if (v0 < 0 || v1 < 0) throw new RangeError("Invalid base64url character");
    if (i >= len) {
      out[p++] = (v0 << 2) | (v1 >>> 4);
      break;
    }
    const c2 = clean.charCodeAt(i++);
    const v2 = c2 < 128 ? B64URL_LOOKUP[c2]! : -1;
    if (v2 < 0) throw new RangeError("Invalid base64url character");
    if (i >= len) {
      out[p++] = (v0 << 2) | (v1 >>> 4);
      out[p++] = ((v1 & 0x0f) << 4) | (v2 >>> 2);
      break;
    }
    const c3 = clean.charCodeAt(i++);
    const v3 = c3 < 128 ? B64URL_LOOKUP[c3]! : -1;
    if (v3 < 0) throw new RangeError("Invalid base64url character");
    out[p++] = (v0 << 2) | (v1 >>> 4);
    out[p++] = ((v1 & 0x0f) << 4) | (v2 >>> 2);
    out[p++] = ((v2 & 0x03) << 6) | v3;
  }
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

export function teaRandomBytes(length: number): Uint8Array {
  if (!Number.isInteger(length) || length < 0) {
    throw new RangeError("Invalid random byte length");
  }
  const out = new Uint8Array(length);
  if (length === 0) return out;
  const gCrypto = globalThis.crypto;
  if (!gCrypto || typeof gCrypto.getRandomValues !== "function") {
    throw new Error("Cryptographically secure random generator (crypto.getRandomValues) is unavailable");
  }
  // WebCrypto caps getRandomValues to 65536 bytes per call.
  const MAX_CHUNK = 65536;
  for (let off = 0; off < length; off += MAX_CHUNK) {
    gCrypto.getRandomValues(out.subarray(off, Math.min(off + MAX_CHUNK, length)));
  }
  return out;
}

// ============================================================================
// SHA-256 (FIPS 180-4) + HMAC-SHA256 (RFC 2104) + HKDF-SHA256 (RFC 5869)
// ============================================================================

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export function sha256(bytes: Uint8Array): Uint8Array {
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i += 1) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, h0, false);
  outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false);
  outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false);
  outView.setUint32(20, h5, false);
  outView.setUint32(24, h6, false);
  outView.setUint32(28, h7, false);
  return out;
}

export function hmacSha256(key: Uint8Array, message: Uint8Array): Uint8Array {
  const blockSize = 64;
  const kBlock = new Uint8Array(blockSize);
  if (key.length > blockSize) {
    kBlock.set(sha256(key));
  } else {
    kBlock.set(key);
  }
  const oPad = new Uint8Array(blockSize);
  const iPad = new Uint8Array(blockSize);
  for (let i = 0; i < blockSize; i += 1) {
    oPad[i] = kBlock[i]! ^ 0x5c;
    iPad[i] = kBlock[i]! ^ 0x36;
  }
  const inner = sha256(concatBytes(iPad, message));
  return sha256(concatBytes(oPad, inner));
}

export function hkdfSha256(ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, length: number): Uint8Array {
  if (!Number.isInteger(length) || length < 0 || length > 255 * 32) {
    throw new RangeError("Invalid HKDF output length");
  }
  const effectiveSalt = salt.length > 0 ? salt : new Uint8Array(32);
  const prk = hmacSha256(effectiveSalt, ikm);
  const blocks = Math.ceil(length / 32);
  const out = new Uint8Array(length);
  let prev: Uint8Array = new Uint8Array(0);
  let off = 0;
  for (let i = 1; i <= blocks; i += 1) {
    const input = new Uint8Array(prev.length + info.length + 1);
    input.set(prev, 0);
    input.set(info, prev.length);
    input[prev.length + info.length] = i;
    prev = hmacSha256(prk, input);
    const take = Math.min(32, length - off);
    out.set(prev.subarray(0, take), off);
    off += take;
  }
  return out;
}

/**
 * Pure TypeScript RFC 2898 PBKDF2-HMAC-SHA256 fallback (Hermes / non-WebCrypto runtimes).
 * Precomputes HMAC key pads once and reuses scratch buffers for minimal GC overhead.
 */
export function pbkdf2Sha256Pure(
  password: Uint8Array,
  salt: Uint8Array,
  iterations: number,
  dkLen: number = TEA_AES_KEY_BYTES,
): Uint8Array {
  if (!Number.isInteger(iterations) || iterations < 1) {
    throw new RangeError("PBKDF2 iterations must be a positive integer");
  }
  if (!Number.isInteger(dkLen) || dkLen < 1) {
    throw new RangeError("PBKDF2 dkLen must be a positive integer");
  }
  const blockSize = 64;
  const kBlock = new Uint8Array(blockSize);
  if (password.length > blockSize) {
    kBlock.set(sha256(password));
  } else {
    kBlock.set(password);
  }
  const iPad = new Uint8Array(blockSize);
  const oPad = new Uint8Array(blockSize);
  for (let i = 0; i < blockSize; i += 1) {
    iPad[i] = kBlock[i]! ^ 0x36;
    oPad[i] = kBlock[i]! ^ 0x5c;
  }

  const innerBuf = new Uint8Array(blockSize + 32);
  innerBuf.set(iPad, 0);
  const outerBuf = new Uint8Array(blockSize + 32);
  outerBuf.set(oPad, 0);

  const hmac32 = (msg32: Uint8Array): Uint8Array => {
    innerBuf.set(msg32, blockSize);
    const inner = sha256(innerBuf);
    outerBuf.set(inner, blockSize);
    return sha256(outerBuf);
  };

  const blocks = Math.ceil(dkLen / 32);
  const out = new Uint8Array(dkLen);
  const firstInput = new Uint8Array(blockSize + salt.length + 4);
  firstInput.set(iPad, 0);
  firstInput.set(salt, blockSize);

  let off = 0;
  for (let blockIdx = 1; blockIdx <= blocks; blockIdx += 1) {
    const pos = blockSize + salt.length;
    firstInput[pos] = (blockIdx >>> 24) & 0xff;
    firstInput[pos + 1] = (blockIdx >>> 16) & 0xff;
    firstInput[pos + 2] = (blockIdx >>> 8) & 0xff;
    firstInput[pos + 3] = blockIdx & 0xff;

    const firstInner = sha256(firstInput);
    outerBuf.set(firstInner, blockSize);
    let u = sha256(outerBuf);
    const t = new Uint8Array(u);

    for (let iter = 2; iter <= iterations; iter += 1) {
      u = hmac32(u);
      for (let j = 0; j < 32; j += 1) {
        t[j] = t[j]! ^ u[j]!;
      }
    }
    const take = Math.min(32, dkLen - off);
    out.set(t.subarray(0, take), off);
    off += take;
  }
  return out;
}

/**
 * RFC 2898 PBKDF2-HMAC-SHA256 using hardware-accelerated WebCrypto `crypto.subtle`
 * when available, falling back transparently to bit-identical `pbkdf2Sha256Pure`.
 */
export async function pbkdf2Sha256(
  password: Uint8Array,
  salt: Uint8Array,
  iterations: number,
  dkLen: number = TEA_AES_KEY_BYTES,
): Promise<Uint8Array> {
  if (!Number.isInteger(iterations) || iterations < 1) {
    throw new RangeError("PBKDF2 iterations must be a positive integer");
  }
  if (!Number.isInteger(dkLen) || dkLen < 1) {
    throw new RangeError("PBKDF2 dkLen must be a positive integer");
  }
  const subtle = globalThis.crypto?.subtle;
  if (subtle) {
    try {
      const pwCopy = new Uint8Array(password.length);
      pwCopy.set(password);
      const saltCopy = new Uint8Array(salt.length);
      saltCopy.set(salt);
      const baseKey = await subtle.importKey("raw", pwCopy, "PBKDF2", false, ["deriveBits"]);
      const bits = await subtle.deriveBits(
        { name: "PBKDF2", hash: "SHA-256", salt: saltCopy, iterations },
        baseKey,
        dkLen * 8,
      );
      return new Uint8Array(bits);
    } catch {
      // Fall back to pure-TS implementation on restricted WebViews / Hermes.
    }
  }
  return pbkdf2Sha256Pure(password, salt, iterations, dkLen);
}

// ============================================================================
// SHA-512 (FIPS 180-4) — used by RFC 8032 Ed25519
// ============================================================================

const MASK64 = 0xffffffffffffffffn;
const SHA512_K: readonly bigint[] = [
  0x428a2f98d728ae22n, 0x7137449123ef65cdn, 0xb5c0fbcfec4d3b2fn, 0xe9b5dba58189dbbcn,
  0x3956c25bf348b538n, 0x59f111f1b605d019n, 0x923f82a4af194f9bn, 0xab1c5ed5da6d8118n,
  0xd807aa98a3030242n, 0x12835b0145706fben, 0x243185be4ee4b28cn, 0x550c7dc3d5ffb4e2n,
  0x72be5d74f27b896fn, 0x80deb1fe3b1696b1n, 0x9bdc06a725c71235n, 0xc19bf174cf692694n,
  0xe49b69c19ef14ad2n, 0xefbe4786384f25e3n, 0x0fc19dc68b8cd5b5n, 0x240ca1cc77ac9c65n,
  0x2de92c6f592b0275n, 0x4a7484aa6ea6e483n, 0x5cb0a9dcbd41fbd4n, 0x76f988da831153b5n,
  0x983e5152ee66dfabn, 0xa831c66d2db43210n, 0xb00327c898fb213fn, 0xbf597fc7beef0ee4n,
  0xc6e00bf33da88fc2n, 0xd5a79147930aa725n, 0x06ca6351e003826fn, 0x142929670a0e6e70n,
  0x27b70a8546d22ffcn, 0x2e1b21385c26c926n, 0x4d2c6dfc5ac42aedn, 0x53380d139d95b3dfn,
  0x650a73548baf63den, 0x766a0abb3c77b2a8n, 0x81c2c92e47edaee6n, 0x92722c851482353bn,
  0xa2bfe8a14cf10364n, 0xa81a664bbc423001n, 0xc24b8b70d0f89791n, 0xc76c51a30654be30n,
  0xd192e819d6ef5218n, 0xd69906245565a910n, 0xf40e35855771202an, 0x106aa07032bbd1b8n,
  0x19a4c116b8d2d0c8n, 0x1e376c085141ab53n, 0x2748774cdf8eeb99n, 0x34b0bcb5e19b48a8n,
  0x391c0cb3c5c95a63n, 0x4ed8aa4ae3418acbn, 0x5b9cca4f7763e373n, 0x682e6ff3d6b2b8a3n,
  0x748f82ee5defb2fcn, 0x78a5636f43172f60n, 0x84c87814a1f0ab72n, 0x8cc702081a6439ecn,
  0x90befffa23631e28n, 0xa4506cebde82bde9n, 0xbef9a3f7b2c67915n, 0xc67178f2e372532bn,
  0xca273eceea26619cn, 0xd186b8c721c0c207n, 0xeada7dd6cde0eb1en, 0xf57d4f7fee6ed178n,
  0x06f067aa72176fban, 0x0a637dc5a2c898a6n, 0x113f9804bef90daen, 0x1b710b35131c471bn,
  0x28db77f523047d84n, 0x32caab7b40c72493n, 0x3c9ebe0a15c9bebcn, 0x431d67c49c100d4cn,
  0x4cc5d4becb3e42b6n, 0x597f299cfc657e2an, 0x5fcb6fab3ad6faecn, 0x6c44198c4a475817n,
];

function rotr64(x: bigint, n: bigint): bigint {
  return ((x >> n) | (x << (64n - n))) & MASK64;
}

export function sha512(bytes: Uint8Array): Uint8Array {
  const bitLen = BigInt(bytes.length) * 8n;
  const paddedLen = Math.ceil((bytes.length + 17) / 128) * 128;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  // 128-bit big-endian bit length in the last 16 bytes (high 64 bits are 0 for JS arrays)
  let rem = bitLen;
  for (let i = paddedLen - 1; i >= paddedLen - 16; i -= 1) {
    buf[i] = Number(rem & 0xffn);
    rem >>= 8n;
  }

  let h0 = 0x6a09e667f3bcc908n;
  let h1 = 0xbb67ae8584caa73bn;
  let h2 = 0x3c6ef372fe94f82bn;
  let h3 = 0xa54ff53a5f1d36f1n;
  let h4 = 0x510e527fade682d1n;
  let h5 = 0x9b05688c2b3e6c1fn;
  let h6 = 0x1f83d9abfb41bd6bn;
  let h7 = 0x5be0cd19137e2179n;

  const w = new Array<bigint>(80);
  for (let off = 0; off < paddedLen; off += 128) {
    for (let i = 0; i < 16; i += 1) {
      let v = 0n;
      const base = off + i * 8;
      for (let j = 0; j < 8; j += 1) v = (v << 8n) | BigInt(buf[base + j]!);
      w[i] = v;
    }
    for (let i = 16; i < 80; i += 1) {
      const w15 = w[i - 15]!;
      const w2 = w[i - 2]!;
      const s0 = rotr64(w15, 1n) ^ rotr64(w15, 8n) ^ (w15 >> 7n);
      const s1 = rotr64(w2, 19n) ^ rotr64(w2, 61n) ^ (w2 >> 6n);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) & MASK64;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 80; i += 1) {
      const S1 = rotr64(e, 14n) ^ rotr64(e, 18n) ^ rotr64(e, 41n);
      const ch = (e & f) ^ ((~e & MASK64) & g);
      const temp1 = (h + S1 + ch + SHA512_K[i]! + w[i]!) & MASK64;
      const S0 = rotr64(a, 28n) ^ rotr64(a, 34n) ^ rotr64(a, 39n);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) & MASK64;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) & MASK64;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) & MASK64;
    }
    h0 = (h0 + a) & MASK64;
    h1 = (h1 + b) & MASK64;
    h2 = (h2 + c) & MASK64;
    h3 = (h3 + d) & MASK64;
    h4 = (h4 + e) & MASK64;
    h5 = (h5 + f) & MASK64;
    h6 = (h6 + g) & MASK64;
    h7 = (h7 + h) & MASK64;
  }

  const out = new Uint8Array(64);
  const words = [h0, h1, h2, h3, h4, h5, h6, h7];
  for (let i = 0; i < 8; i += 1) {
    let v = words[i]!;
    for (let j = 7; j >= 0; j -= 1) {
      out[i * 8 + j] = Number(v & 0xffn);
      v >>= 8n;
    }
  }
  return out;
}

// ============================================================================
// Curve25519 Field Arithmetic: X25519 (RFC 7748) & Ed25519 (RFC 8032)
// ============================================================================

const FIELD_P = (1n << 255n) - 19n;
const ED_L = (1n << 252n) + 27742317777372353535851937790883648493n;

function modP(a: bigint): bigint {
  const r = a % FIELD_P;
  return r >= 0n ? r : r + FIELD_P;
}

function modPow(base: bigint, exp: bigint, modulus: bigint = FIELD_P): bigint {
  let result = 1n;
  let b = ((base % modulus) + modulus) % modulus;
  let e = exp;
  while (e > 0n) {
    if ((e & 1n) === 1n) result = (result * b) % modulus;
    b = (b * b) % modulus;
    e >>= 1n;
  }
  return result;
}

function invP(a: bigint): bigint {
  return modPow(a, FIELD_P - 2n, FIELD_P);
}

function leBytesToBigInt(bytes: Uint8Array): bigint {
  let acc = 0n;
  for (let i = bytes.length - 1; i >= 0; i -= 1) {
    acc = (acc << 8n) | BigInt(bytes[i]!);
  }
  return acc;
}

function bigIntToLeBytes32(n: bigint): Uint8Array {
  const out = new Uint8Array(32);
  let cur = n;
  for (let i = 0; i < 32; i += 1) {
    out[i] = Number(cur & 0xffn);
    cur >>= 8n;
  }
  return out;
}

const X25519_A24 = 121665n;
const X25519_BASEPOINT = new Uint8Array(32);
X25519_BASEPOINT[0] = 9;

function clampCurve25519Scalar(scalar: Uint8Array): Uint8Array {
  const out = new Uint8Array(scalar);
  out[0] = (out[0] ?? 0) & 248;
  out[31] = ((out[31] ?? 0) & 127) | 64;
  return out;
}

export function x25519ScalarMult(scalarBytes: Uint8Array, uBytes: Uint8Array): Uint8Array {
  if (scalarBytes.length !== TEA_X25519_KEY_BYTES || uBytes.length !== TEA_X25519_KEY_BYTES) {
    throw new RangeError("X25519 requires 32-byte scalar and 32-byte u-coordinate");
  }
  const k = leBytesToBigInt(clampCurve25519Scalar(scalarBytes));
  const uCopy = new Uint8Array(uBytes);
  uCopy[31] = uCopy[31]! & 127;
  const x1 = modP(leBytesToBigInt(uCopy));

  let x2 = 1n;
  let z2 = 0n;
  let x3 = x1;
  let z3 = 1n;
  let swap = 0n;

  for (let t = 254; t >= 0; t -= 1) {
    const kt = (k >> BigInt(t)) & 1n;
    swap ^= kt;
    if (swap === 1n) {
      [x2, x3] = [x3, x2];
      [z2, z3] = [z3, z2];
    }
    swap = kt;

    const A = modP(x2 + z2);
    const AA = modP(A * A);
    const B = modP(x2 - z2);
    const BB = modP(B * B);
    const E = modP(AA - BB);
    const C = modP(x3 + z3);
    const D = modP(x3 - z3);
    const DA = modP(D * A);
    const CB = modP(C * B);
    const daPlusCb = modP(DA + CB);
    const daMinusCb = modP(DA - CB);
    x3 = modP(daPlusCb * daPlusCb);
    z3 = modP(x1 * modP(daMinusCb * daMinusCb));
    x2 = modP(AA * BB);
    z2 = modP(E * modP(AA + X25519_A24 * E));
  }

  if (swap === 1n) {
    [x2, x3] = [x3, x2];
    [z2, z3] = [z3, z2];
  }

  const res = modP(x2 * invP(z2));
  return bigIntToLeBytes32(res);
}

export function x25519GetPublicKey(privateKey: Uint8Array): Uint8Array {
  return x25519ScalarMult(privateKey, X25519_BASEPOINT);
}

export function x25519SharedSecret(privateKey: Uint8Array, peerPublicKey: Uint8Array): Uint8Array {
  const shared = x25519ScalarMult(privateKey, peerPublicKey);
  let nonZero = 0;
  for (let i = 0; i < shared.length; i += 1) nonZero |= shared[i]!;
  if (nonZero === 0) {
    throw new Error("X25519 rejected low-order peer public key");
  }
  return shared;
}

// ---- Ed25519 (RFC 8032 Section 5.1) ----

const ED_D = modP(-121665n * invP(121666n));
const ED_D2 = modP(2n * ED_D);
const ED_SQRT_M1 = modPow(2n, (FIELD_P - 1n) / 4n, FIELD_P);

type EdPoint = readonly [bigint, bigint, bigint, bigint]; // [X, Y, Z, T]

const ED_ZERO: EdPoint = [0n, 1n, 1n, 0n];

function edRecoverX(y: bigint, sign: number): bigint | null {
  if (y >= FIELD_P) return null;
  const y2 = modP(y * y);
  const u = modP(y2 - 1n);
  const v = modP(ED_D * y2 + 1n);
  const v3 = modP(modP(v * v) * v);
  const v7 = modP(modP(v3 * v3) * v);
  let x = modP(modP(u * v3) * modPow(modP(u * v7), (FIELD_P - 5n) / 8n, FIELD_P));
  const vx2 = modP(v * modP(x * x));
  if (vx2 !== u) {
    if (vx2 === modP(-u)) {
      x = modP(x * ED_SQRT_M1);
    } else {
      return null;
    }
  }
  if (x === 0n && sign === 1) return null;
  if (Number(x & 1n) !== sign) x = FIELD_P - x;
  return x;
}

const ED_BY = modP(4n * invP(5n));
const ED_BX = edRecoverX(ED_BY, 0)!;
const ED_BASE: EdPoint = [ED_BX, ED_BY, 1n, modP(ED_BX * ED_BY)];

function edPointAdd(p1: EdPoint, p2: EdPoint): EdPoint {
  const [X1, Y1, Z1, T1] = p1;
  const [X2, Y2, Z2, T2] = p2;
  const A = modP((Y1 - X1) * (Y2 - X2));
  const B = modP((Y1 + X1) * (Y2 + X2));
  const C = modP(T1 * ED_D2 * T2);
  const D = modP(Z1 * 2n * Z2);
  const E = modP(B - A);
  const F = modP(D - C);
  const G = modP(D + C);
  const H = modP(B + A);
  return [modP(E * F), modP(G * H), modP(F * G), modP(E * H)];
}

function edScalarMult(point: EdPoint, scalar: bigint): EdPoint {
  let result: EdPoint = ED_ZERO;
  let addend: EdPoint = point;
  let k = scalar;
  while (k > 0n) {
    if ((k & 1n) === 1n) result = edPointAdd(result, addend);
    addend = edPointAdd(addend, addend);
    k >>= 1n;
  }
  return result;
}

function edEncodePoint(point: EdPoint): Uint8Array {
  const [X, Y, Z] = point;
  const zInv = invP(Z);
  const x = modP(X * zInv);
  const y = modP(Y * zInv);
  const bytes = bigIntToLeBytes32(y);
  if ((x & 1n) === 1n) bytes[31] = bytes[31]! | 0x80;
  return bytes;
}

function edDecodePoint(bytes: Uint8Array): EdPoint | null {
  if (bytes.length !== TEA_ED25519_PUBLIC_BYTES) return null;
  const copy = new Uint8Array(bytes);
  const sign = (copy[31]! >> 7) & 1;
  copy[31] = copy[31]! & 0x7f;
  const y = leBytesToBigInt(copy);
  const x = edRecoverX(y, sign);
  if (x === null) return null;
  return [x, y, 1n, modP(x * y)];
}

function edPointEqual(p1: EdPoint, p2: EdPoint): boolean {
  const [X1, Y1, Z1] = p1;
  const [X2, Y2, Z2] = p2;
  return modP(X1 * Z2) === modP(X2 * Z1) && modP(Y1 * Z2) === modP(Y2 * Z1);
}

export function ed25519GetPublicKey(seed32: Uint8Array): Uint8Array {
  if (seed32.length !== TEA_ED25519_SEED_BYTES) {
    throw new RangeError("Ed25519 private seed must be 32 bytes");
  }
  const h = sha512(seed32);
  const a = leBytesToBigInt(clampCurve25519Scalar(h.subarray(0, 32)));
  return edEncodePoint(edScalarMult(ED_BASE, a));
}

export function ed25519Sign(message: Uint8Array, seed32: Uint8Array): Uint8Array {
  if (seed32.length !== TEA_ED25519_SEED_BYTES) {
    throw new RangeError("Ed25519 private seed must be 32 bytes");
  }
  const h = sha512(seed32);
  const a = leBytesToBigInt(clampCurve25519Scalar(h.subarray(0, 32)));
  const prefix = h.subarray(32, 64);
  const pub = edEncodePoint(edScalarMult(ED_BASE, a));

  const r = leBytesToBigInt(sha512(concatBytes(prefix, message))) % ED_L;
  const R = edEncodePoint(edScalarMult(ED_BASE, r));
  const k = leBytesToBigInt(sha512(concatBytes(R, pub, message))) % ED_L;
  const S = (r + k * a) % ED_L;

  const sig = new Uint8Array(TEA_ED25519_SIG_BYTES);
  sig.set(R, 0);
  sig.set(bigIntToLeBytes32(S), 32);
  return sig;
}

export function ed25519Verify(signature64: Uint8Array, message: Uint8Array, publicKey32: Uint8Array): boolean {
  if (signature64.length !== TEA_ED25519_SIG_BYTES || publicKey32.length !== TEA_ED25519_PUBLIC_BYTES) {
    return false;
  }
  const rBytes = signature64.subarray(0, 32);
  const sBytes = signature64.subarray(32, 64);
  const S = leBytesToBigInt(sBytes);
  // Enforce canonical S < L to reject malleable signatures.
  if (S >= ED_L) return false;
  const A = edDecodePoint(publicKey32);
  const R = edDecodePoint(rBytes);
  if (!A || !R) return false;
  const k = leBytesToBigInt(sha512(concatBytes(rBytes, publicKey32, message))) % ED_L;
  const lhs = edScalarMult(ED_BASE, S);
  const rhs = edPointAdd(R, edScalarMult(A, k));
  return edPointEqual(lhs, rhs);
}

// ============================================================================
// AES-256-GCM (FIPS 197 + NIST SP 800-38D) — WebCrypto Fast Path + Pure-TS Fallback
// ============================================================================

const AES_SBOX = new Uint8Array([
  0x63, 0x7c, 0x77, 0x7b, 0xf2, 0x6b, 0x6f, 0xc5, 0x30, 0x01, 0x67, 0x2b, 0xfe, 0xd7, 0xab, 0x76,
  0xca, 0x82, 0xc9, 0x7d, 0xfa, 0x59, 0x47, 0xf0, 0xad, 0xd4, 0xa2, 0xaf, 0x9c, 0xa4, 0x72, 0xc0,
  0xb7, 0xfd, 0x93, 0x26, 0x36, 0x3f, 0xf7, 0xcc, 0x34, 0xa5, 0xe5, 0xf1, 0x71, 0xd8, 0x31, 0x15,
  0x04, 0xc7, 0x23, 0xc3, 0x18, 0x96, 0x05, 0x9a, 0x07, 0x12, 0x80, 0xe2, 0xeb, 0x27, 0xb2, 0x75,
  0x09, 0x83, 0x2c, 0x1a, 0x1b, 0x6e, 0x5a, 0xa0, 0x52, 0x3b, 0xd6, 0xb3, 0x29, 0xe3, 0x2f, 0x84,
  0x53, 0xd1, 0x00, 0xed, 0x20, 0xfc, 0xb1, 0x5b, 0x6a, 0xcb, 0xbe, 0x39, 0x4a, 0x4c, 0x58, 0xcf,
  0xd0, 0xef, 0xaa, 0xfb, 0x43, 0x4d, 0x33, 0x85, 0x45, 0xf9, 0x02, 0x7f, 0x50, 0x3c, 0x9f, 0xa8,
  0x51, 0xa3, 0x40, 0x8f, 0x92, 0x9d, 0x38, 0xf5, 0xbc, 0xb6, 0xda, 0x21, 0x10, 0xff, 0xf3, 0xd2,
  0xcd, 0x0c, 0x13, 0xec, 0x5f, 0x97, 0x44, 0x17, 0xc4, 0xa7, 0x7e, 0x3d, 0x64, 0x5d, 0x19, 0x73,
  0x60, 0x81, 0x4f, 0xdc, 0x22, 0x2a, 0x90, 0x88, 0x46, 0xee, 0xb8, 0x14, 0xde, 0x5e, 0x0b, 0xdb,
  0xe0, 0x32, 0x3a, 0x0a, 0x49, 0x06, 0x24, 0x5c, 0xc2, 0xd3, 0xac, 0x62, 0x91, 0x95, 0xe4, 0x79,
  0xe7, 0xc8, 0x37, 0x6d, 0x8d, 0xd5, 0x4e, 0xa9, 0x6c, 0x56, 0xf4, 0xea, 0x65, 0x7a, 0xae, 0x08,
  0xba, 0x78, 0x25, 0x2e, 0x1c, 0xa6, 0xb4, 0xc6, 0xe8, 0xdd, 0x74, 0x1f, 0x4b, 0xbd, 0x8b, 0x8a,
  0x70, 0x3e, 0xb5, 0x66, 0x48, 0x03, 0xf6, 0x0e, 0x61, 0x35, 0x57, 0xb9, 0x86, 0xc1, 0x1d, 0x9e,
  0xe1, 0xf8, 0x98, 0x11, 0x69, 0xd9, 0x8e, 0x94, 0x9b, 0x1e, 0x87, 0xe9, 0xce, 0x55, 0x28, 0xdf,
  0x8c, 0xa1, 0x89, 0x0d, 0xbf, 0xe6, 0x42, 0x68, 0x41, 0x99, 0x2d, 0x0f, 0xb0, 0x54, 0xbb, 0x16,
]);

const AES_RCON = new Uint8Array([0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40]);

function xtime(b: number): number {
  return ((b << 1) ^ ((b & 0x80) ? 0x1b : 0)) & 0xff;
}

function aes256ExpandKey(key: Uint8Array): Uint8Array {
  // 15 round keys * 16 bytes = 240 bytes
  const rk = new Uint8Array(240);
  rk.set(key);
  let bytesGenerated = 32;
  let rconIdx = 0;
  const temp = new Uint8Array(4);
  while (bytesGenerated < 240) {
    temp[0] = rk[bytesGenerated - 4]!;
    temp[1] = rk[bytesGenerated - 3]!;
    temp[2] = rk[bytesGenerated - 2]!;
    temp[3] = rk[bytesGenerated - 1]!;
    if (bytesGenerated % 32 === 0) {
      const t0 = temp[0]!;
      temp[0] = AES_SBOX[temp[1]!]! ^ AES_RCON[rconIdx++]!;
      temp[1] = AES_SBOX[temp[2]!]!;
      temp[2] = AES_SBOX[temp[3]!]!;
      temp[3] = AES_SBOX[t0]!;
    } else if (bytesGenerated % 32 === 16) {
      temp[0] = AES_SBOX[temp[0]!]!;
      temp[1] = AES_SBOX[temp[1]!]!;
      temp[2] = AES_SBOX[temp[2]!]!;
      temp[3] = AES_SBOX[temp[3]!]!;
    }
    for (let i = 0; i < 4; i += 1) {
      rk[bytesGenerated] = rk[bytesGenerated - 32]! ^ temp[i]!;
      bytesGenerated += 1;
    }
  }
  return rk;
}

function aes256EncryptBlock(rk: Uint8Array, input: Uint8Array): Uint8Array {
  const s = new Uint8Array(16);
  for (let i = 0; i < 16; i += 1) s[i] = input[i]! ^ rk[i]!;

  for (let round = 1; round <= 14; round += 1) {
    // SubBytes + ShiftRows
    const t0 = AES_SBOX[s[0]!]!;
    const t1 = AES_SBOX[s[5]!]!;
    const t2 = AES_SBOX[s[10]!]!;
    const t3 = AES_SBOX[s[15]!]!;
    const t4 = AES_SBOX[s[4]!]!;
    const t5 = AES_SBOX[s[9]!]!;
    const t6 = AES_SBOX[s[14]!]!;
    const t7 = AES_SBOX[s[3]!]!;
    const t8 = AES_SBOX[s[8]!]!;
    const t9 = AES_SBOX[s[13]!]!;
    const t10 = AES_SBOX[s[2]!]!;
    const t11 = AES_SBOX[s[7]!]!;
    const t12 = AES_SBOX[s[12]!]!;
    const t13 = AES_SBOX[s[1]!]!;
    const t14 = AES_SBOX[s[6]!]!;
    const t15 = AES_SBOX[s[11]!]!;

    const rkOff = round * 16;
    if (round < 14) {
      // MixColumns + AddRoundKey
      const cols: readonly [number, number, number, number][] = [
        [t0, t1, t2, t3],
        [t4, t5, t6, t7],
        [t8, t9, t10, t11],
        [t12, t13, t14, t15],
      ];
      for (let c = 0; c < 4; c += 1) {
        const [a0, a1, a2, a3] = cols[c]!;
        const x01 = xtime(a0 ^ a1);
        const x12 = xtime(a1 ^ a2);
        const x23 = xtime(a2 ^ a3);
        const x30 = xtime(a3 ^ a0);
        const all = a0 ^ a1 ^ a2 ^ a3;
        const base = c * 4;
        s[base] = (a0 ^ all ^ x01) ^ rk[rkOff + base]!;
        s[base + 1] = (a1 ^ all ^ x12) ^ rk[rkOff + base + 1]!;
        s[base + 2] = (a2 ^ all ^ x23) ^ rk[rkOff + base + 2]!;
        s[base + 3] = (a3 ^ all ^ x30) ^ rk[rkOff + base + 3]!;
      }
    } else {
      const shifted = [t0, t1, t2, t3, t4, t5, t6, t7, t8, t9, t10, t11, t12, t13, t14, t15];
      for (let i = 0; i < 16; i += 1) s[i] = shifted[i]! ^ rk[rkOff + i]!;
    }
  }
  return s;
}

function gf128Mul(x: Uint8Array, y: Uint8Array): Uint8Array {
  let zHi = 0n;
  let zLo = 0n;
  let vHi = 0n;
  let vLo = 0n;
  for (let i = 0; i < 8; i += 1) {
    vHi = (vHi << 8n) | BigInt(y[i]!);
    vLo = (vLo << 8n) | BigInt(y[i + 8]!);
  }
  const R_HI = 0xe100000000000000n;
  for (let byteIdx = 0; byteIdx < 16; byteIdx += 1) {
    const xb = x[byteIdx]!;
    for (let bit = 7; bit >= 0; bit -= 1) {
      if (((xb >>> bit) & 1) === 1) {
        zHi ^= vHi;
        zLo ^= vLo;
      }
      const lsb = vLo & 1n;
      const carry = (vHi & 1n) << 63n;
      vLo = (vLo >> 1n) | carry;
      vHi >>= 1n;
      if (lsb === 1n) vHi ^= R_HI;
    }
  }
  const out = new Uint8Array(16);
  for (let i = 7; i >= 0; i -= 1) {
    out[i] = Number(zHi & 0xffn);
    zHi >>= 8n;
    out[i + 8] = Number(zLo & 0xffn);
    zLo >>= 8n;
  }
  return out;
}

function ghash(H: Uint8Array, aad: Uint8Array, ciphertext: Uint8Array): Uint8Array {
  let y: Uint8Array = new Uint8Array(16);
  const block = new Uint8Array(16);

  const feed = (data: Uint8Array) => {
    for (let off = 0; off < data.length; off += 16) {
      block.fill(0);
      const chunk = data.subarray(off, Math.min(off + 16, data.length));
      block.set(chunk);
      for (let i = 0; i < 16; i += 1) y[i] = y[i]! ^ block[i]!;
      y = gf128Mul(y, H);
    }
  };

  feed(aad);
  feed(ciphertext);

  // Final 128-bit length block: [len(A)*8 (64-bit BE) || len(C)*8 (64-bit BE)]
  block.fill(0);
  const view = new DataView(block.buffer);
  const aadBits = aad.length * 8;
  const ctBits = ciphertext.length * 8;
  view.setUint32(0, Math.floor(aadBits / 0x100000000), false);
  view.setUint32(4, aadBits >>> 0, false);
  view.setUint32(8, Math.floor(ctBits / 0x100000000), false);
  view.setUint32(12, ctBits >>> 0, false);
  for (let i = 0; i < 16; i += 1) y[i] = y[i]! ^ block[i]!;
  return gf128Mul(y, H);
}

function inc32(counter: Uint8Array): void {
  let c =
    ((counter[12]! << 24) | (counter[13]! << 16) | (counter[14]! << 8) | counter[15]!) >>> 0;
  c = (c + 1) >>> 0;
  counter[12] = (c >>> 24) & 0xff;
  counter[13] = (c >>> 16) & 0xff;
  counter[14] = (c >>> 8) & 0xff;
  counter[15] = c & 0xff;
}

function gctr(rk: Uint8Array, icb: Uint8Array, input: Uint8Array): Uint8Array {
  const out = new Uint8Array(input.length);
  const cb = new Uint8Array(icb);
  for (let off = 0; off < input.length; off += 16) {
    const ks = aes256EncryptBlock(rk, cb);
    const take = Math.min(16, input.length - off);
    for (let i = 0; i < take; i += 1) {
      out[off + i] = input[off + i]! ^ ks[i]!;
    }
    inc32(cb);
  }
  return out;
}

export function aes256GcmEncryptSync(
  key32: Uint8Array,
  iv12: Uint8Array,
  plaintext: Uint8Array,
  aad: Uint8Array = new Uint8Array(0),
): Uint8Array {
  if (key32.length !== TEA_AES_KEY_BYTES) throw new RangeError("AES-256-GCM requires a 32-byte key");
  if (iv12.length !== TEA_AES_IV_BYTES) throw new RangeError("AES-256-GCM requires a 12-byte IV");
  const rk = aes256ExpandKey(key32);
  const H = aes256EncryptBlock(rk, new Uint8Array(16));
  const j0 = new Uint8Array(16);
  j0.set(iv12, 0);
  j0[15] = 1;
  const icb = new Uint8Array(j0);
  inc32(icb);
  const ct = gctr(rk, icb, plaintext);
  const s = ghash(H, aad, ct);
  const e0 = aes256EncryptBlock(rk, j0);
  const tag = new Uint8Array(TEA_AES_TAG_BYTES);
  for (let i = 0; i < TEA_AES_TAG_BYTES; i += 1) tag[i] = s[i]! ^ e0[i]!;
  return concatBytes(ct, tag);
}

export function aes256GcmDecryptSync(
  key32: Uint8Array,
  iv12: Uint8Array,
  ciphertextWithTag: Uint8Array,
  aad: Uint8Array = new Uint8Array(0),
): Uint8Array | null {
  if (key32.length !== TEA_AES_KEY_BYTES || iv12.length !== TEA_AES_IV_BYTES) return null;
  if (ciphertextWithTag.length < TEA_AES_TAG_BYTES) return null;
  const ctLen = ciphertextWithTag.length - TEA_AES_TAG_BYTES;
  const ct = ciphertextWithTag.subarray(0, ctLen);
  const actualTag = ciphertextWithTag.subarray(ctLen);
  const rk = aes256ExpandKey(key32);
  const H = aes256EncryptBlock(rk, new Uint8Array(16));
  const j0 = new Uint8Array(16);
  j0.set(iv12, 0);
  j0[15] = 1;
  const s = ghash(H, aad, ct);
  const e0 = aes256EncryptBlock(rk, j0);
  const expectedTag = new Uint8Array(TEA_AES_TAG_BYTES);
  for (let i = 0; i < TEA_AES_TAG_BYTES; i += 1) expectedTag[i] = s[i]! ^ e0[i]!;
  if (!constantTimeEqual(expectedTag, actualTag)) return null;
  const icb = new Uint8Array(j0);
  inc32(icb);
  return gctr(rk, icb, ct);
}

function toArrayBufferView(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  return copy;
}

export async function aes256GcmEncrypt(
  key32: Uint8Array,
  iv12: Uint8Array,
  plaintext: Uint8Array,
  aad: Uint8Array = new Uint8Array(0),
): Promise<Uint8Array> {
  if (key32.length !== TEA_AES_KEY_BYTES) throw new RangeError("AES-256-GCM requires a 32-byte key");
  if (iv12.length !== TEA_AES_IV_BYTES) throw new RangeError("AES-256-GCM requires a 12-byte IV");
  const subtle = globalThis.crypto?.subtle;
  if (subtle) {
    try {
      const cryptoKey = await subtle.importKey("raw", toArrayBufferView(key32), { name: "AES-GCM" }, false, ["encrypt"]);
      const params: AesGcmParams = {
        name: "AES-GCM",
        iv: toArrayBufferView(iv12),
        tagLength: 128,
        ...(aad.length > 0 ? { additionalData: toArrayBufferView(aad) } : {}),
      };
      const out = await subtle.encrypt(params, cryptoKey, toArrayBufferView(plaintext));
      return new Uint8Array(out);
    } catch {
      // Fallback to pure-TS AES-256-GCM if runtime WebCrypto is restricted.
    }
  }
  return aes256GcmEncryptSync(key32, iv12, plaintext, aad);
}

export async function aes256GcmDecrypt(
  key32: Uint8Array,
  iv12: Uint8Array,
  ciphertextWithTag: Uint8Array,
  aad: Uint8Array = new Uint8Array(0),
): Promise<Uint8Array | null> {
  if (key32.length !== TEA_AES_KEY_BYTES || iv12.length !== TEA_AES_IV_BYTES) return null;
  if (ciphertextWithTag.length < TEA_AES_TAG_BYTES) return null;
  const subtle = globalThis.crypto?.subtle;
  if (subtle) {
    try {
      const cryptoKey = await subtle.importKey("raw", toArrayBufferView(key32), { name: "AES-GCM" }, false, ["decrypt"]);
      const params: AesGcmParams = {
        name: "AES-GCM",
        iv: toArrayBufferView(iv12),
        tagLength: 128,
        ...(aad.length > 0 ? { additionalData: toArrayBufferView(aad) } : {}),
      };
      const plain = await subtle.decrypt(params, cryptoKey, toArrayBufferView(ciphertextWithTag));
      return new Uint8Array(plain);
    } catch {
      // Authentication failure on WebCrypto must fail closed (never retry plaintext).
      return null;
    }
  }
  return aes256GcmDecryptSync(key32, iv12, ciphertextWithTag, aad);
}

// ============================================================================
// Tea House Identity, SAS Fingerprint, Device Vault, 1v1 DM & Group Sender Keys
// ============================================================================

export interface TeaIdentityKeys {
  identityId: string;
  signPublicKey: string;
  signPrivateKey: string;
  dhPublicKey: string;
  dhPrivateKey: string;
  fingerprint: string;
}

export interface TeaPublicKeyBundle {
  identityId: string;
  signPublicKey: string;
  dhPublicKey: string;
  fingerprint: string;
}

export interface TeaSealedVaultEnvelope {
  version: number;
  identityId: string;
  salt: string;
  iv: string;
  ciphertext: string;
  aad: string;
  kdf?: "pbkdf2-sha256";
  kdfIterations?: number;
}

export interface TeaVaultSecretPayload {
  identityId: string;
  signPublicKey: string;
  signPrivateKey: string;
  dhPublicKey: string;
  dhPrivateKey: string;
  fingerprint: string;
}

export interface TeaCipherPayload {
  nonce: string;
  ciphertext: string;
  signature: string;
  aad: string;
}

export interface TeaSenderKeyWrapEnvelope {
  recipientIdentityId: string;
  nonce: string;
  ciphertext: string;
  signature: string;
}

export function deriveTeaIdentityId(signPublicKey: string, dhPublicKey: string): string {
  const hash = sha256(teaUtf8Encode(`herdr-tea-id-v1:${signPublicKey}:${dhPublicKey}`));
  return `tea_${bytesToBase64Url(hash.subarray(0, 18))}`;
}

export function computeTeaFingerprint(signPublicKey: string, dhPublicKey: string): string {
  const hash = sha256(teaUtf8Encode(`herdr-tea-fp-v1:${signPublicKey}:${dhPublicKey}`));
  const hex = bytesToHex(hash.subarray(0, 8)).toUpperCase();
  return `${hex.slice(0, 4)} · ${hex.slice(4, 8)} · ${hex.slice(8, 12)} · ${hex.slice(12, 16)}`;
}

export function computePairwiseSasFingerprint(
  local: { signPublicKey: string; dhPublicKey: string },
  peer: { signPublicKey: string; dhPublicKey: string },
): string {
  const a = `${local.signPublicKey}:${local.dhPublicKey}`;
  const b = `${peer.signPublicKey}:${peer.dhPublicKey}`;
  const ordered = a <= b ? `${a}|${b}` : `${b}|${a}`;
  const hash = sha256(teaUtf8Encode(`herdr-tea-sas-v1:${ordered}`));
  const hex = bytesToHex(hash.subarray(0, 8)).toUpperCase();
  return `${hex.slice(0, 4)} · ${hex.slice(4, 8)} · ${hex.slice(8, 12)} · ${hex.slice(12, 16)}`;
}

export function generateTeaIdentityKeys(): TeaIdentityKeys {
  const signSeed = teaRandomBytes(TEA_ED25519_SEED_BYTES);
  const signPub = ed25519GetPublicKey(signSeed);
  const dhPriv = clampCurve25519Scalar(teaRandomBytes(TEA_X25519_KEY_BYTES));
  const dhPub = x25519GetPublicKey(dhPriv);

  const signPublicKey = bytesToBase64Url(signPub);
  const signPrivateKey = bytesToBase64Url(signSeed);
  const dhPublicKey = bytesToBase64Url(dhPub);
  const dhPrivateKey = bytesToBase64Url(dhPriv);

  return {
    identityId: deriveTeaIdentityId(signPublicKey, dhPublicKey),
    signPublicKey,
    signPrivateKey,
    dhPublicKey,
    dhPrivateKey,
    fingerprint: computeTeaFingerprint(signPublicKey, dhPublicKey),
  };
}

export function signTeaDeviceBindProof(
  keys: Pick<TeaIdentityKeys, "identityId" | "signPrivateKey" | "dhPublicKey">,
  deviceId: string,
): string {
  const msg = teaUtf8Encode(`herdr-tea-bind-v1:${keys.identityId}:${deviceId}:${keys.dhPublicKey}`);
  const sig = ed25519Sign(msg, base64UrlToBytes(keys.signPrivateKey));
  return bytesToBase64Url(sig);
}

export function verifyTeaDeviceBindProof(
  identityId: string,
  deviceId: string,
  signPublicKey: string,
  dhPublicKey: string,
  proofSignature: string,
): boolean {
  try {
    if (deriveTeaIdentityId(signPublicKey, dhPublicKey) !== identityId) return false;
    const msg = teaUtf8Encode(`herdr-tea-bind-v1:${identityId}:${deviceId}:${dhPublicKey}`);
    return ed25519Verify(base64UrlToBytes(proofSignature), msg, base64UrlToBytes(signPublicKey));
  } catch {
    return false;
  }
}

/**
 * Generates a 256-bit cryptographically random client-only vault sync key (43 base64url chars).
 * Stored exclusively on user devices and NEVER transmitted to the Relay.
 */
export function generateTeaVaultSyncKey(): string {
  return bytesToBase64Url(teaRandomBytes(TEA_VAULT_SYNC_KEY_BYTES));
}

function assertNotPublicRelayDefaultSecret(pairSecret: string): void {
  if (/^herdr-tea-vault-default::/i.test(pairSecret.trim())) {
    throw new Error("Refusing to seal zero-knowledge vault with a public Relay URL-derived secret");
  }
}

export async function sealTeaDeviceVault(
  pairSecret: string,
  accountId: string,
  keys: TeaIdentityKeys,
  version = 1,
  iterations = TEA_VAULT_PBKDF2_ITERATIONS,
): Promise<TeaSealedVaultEnvelope> {
  if (!pairSecret || pairSecret.trim().length < 8) {
    throw new Error("Vault pair secret must be at least 8 characters");
  }
  assertNotPublicRelayDefaultSecret(pairSecret);
  if (!Number.isInteger(iterations) || iterations < TEA_VAULT_PBKDF2_ITERATIONS) {
    throw new Error(`Vault PBKDF2 iterations must be at least ${TEA_VAULT_PBKDF2_ITERATIONS}`);
  }
  const salt = teaRandomBytes(TEA_VAULT_SALT_BYTES);
  const iv = teaRandomBytes(TEA_AES_IV_BYTES);
  const aadStr = `herdr-tea-vault-v2:${accountId}:${keys.identityId}:v${version}:pbkdf2-${iterations}`;
  const pbkdf2Salt = concatBytes(
    salt,
    teaUtf8Encode(`|herdr-tea-vault-key-v2|${accountId}|${keys.identityId}`),
  );
  const key = await pbkdf2Sha256(teaUtf8Encode(pairSecret), pbkdf2Salt, iterations, TEA_AES_KEY_BYTES);
  const payload: TeaVaultSecretPayload = {
    identityId: keys.identityId,
    signPublicKey: keys.signPublicKey,
    signPrivateKey: keys.signPrivateKey,
    dhPublicKey: keys.dhPublicKey,
    dhPrivateKey: keys.dhPrivateKey,
    fingerprint: keys.fingerprint,
  };
  const ct = await aes256GcmEncrypt(key, iv, teaUtf8Encode(JSON.stringify(payload)), teaUtf8Encode(aadStr));
  return {
    version,
    identityId: keys.identityId,
    salt: bytesToBase64Url(salt),
    iv: bytesToBase64Url(iv),
    ciphertext: bytesToBase64Url(ct),
    aad: aadStr,
    kdf: "pbkdf2-sha256",
    kdfIterations: iterations,
  };
}

export async function openTeaDeviceVault(
  pairSecret: string,
  accountId: string,
  envelope: TeaSealedVaultEnvelope,
): Promise<TeaIdentityKeys | null> {
  try {
    if (!pairSecret || pairSecret.trim().length < 8) return null;
    const salt = base64UrlToBytes(envelope.salt);
    const iv = base64UrlToBytes(envelope.iv);
    const ct = base64UrlToBytes(envelope.ciphertext);
    const iterations = envelope.kdfIterations ?? TEA_VAULT_PBKDF2_ITERATIONS;
    if (!Number.isInteger(iterations) || iterations < TEA_VAULT_PBKDF2_ITERATIONS) {
      return null;
    }
    const expectedAad = `herdr-tea-vault-v2:${accountId}:${envelope.identityId}:v${envelope.version}:pbkdf2-${iterations}`;
    if (envelope.aad !== expectedAad) return null;
    const pbkdf2Salt = concatBytes(
      salt,
      teaUtf8Encode(`|herdr-tea-vault-key-v2|${accountId}|${envelope.identityId}`),
    );
    const key = await pbkdf2Sha256(teaUtf8Encode(pairSecret), pbkdf2Salt, iterations, TEA_AES_KEY_BYTES);
    const plain = await aes256GcmDecrypt(key, iv, ct, teaUtf8Encode(expectedAad));
    if (!plain) return null;
    const parsed = JSON.parse(teaUtf8Decode(plain)) as Partial<TeaVaultSecretPayload>;
    if (
      typeof parsed.signPublicKey !== "string" ||
      typeof parsed.signPrivateKey !== "string" ||
      typeof parsed.dhPublicKey !== "string" ||
      typeof parsed.dhPrivateKey !== "string"
    ) {
      return null;
    }
    const derivedId = deriveTeaIdentityId(parsed.signPublicKey, parsed.dhPublicKey);
    if (derivedId !== envelope.identityId) return null;
    // Verify private keys match public keys.
    const checkSignPub = bytesToBase64Url(ed25519GetPublicKey(base64UrlToBytes(parsed.signPrivateKey)));
    const checkDhPub = bytesToBase64Url(x25519GetPublicKey(base64UrlToBytes(parsed.dhPrivateKey)));
    if (checkSignPub !== parsed.signPublicKey || checkDhPub !== parsed.dhPublicKey) return null;
    return {
      identityId: derivedId,
      signPublicKey: parsed.signPublicKey,
      signPrivateKey: parsed.signPrivateKey,
      dhPublicKey: parsed.dhPublicKey,
      dhPrivateKey: parsed.dhPrivateKey,
      fingerprint: computeTeaFingerprint(parsed.signPublicKey, parsed.dhPublicKey),
    };
  } catch {
    return null;
  }
}

export function deriveDmRoomKey(
  localDhPrivateKey: string,
  peerDhPublicKey: string,
  roomId: string,
): Uint8Array {
  const shared = x25519SharedSecret(base64UrlToBytes(localDhPrivateKey), base64UrlToBytes(peerDhPublicKey));
  return hkdfSha256(
    shared,
    teaUtf8Encode(`herdr-tea-dm-salt-v1:${roomId}`),
    teaUtf8Encode(`herdr-tea-dm-aead-v1:${roomId}`),
    TEA_AES_KEY_BYTES,
  );
}

function buildMessageSignatureInput(
  aad: string,
  nonce: string,
  ciphertext: string,
): Uint8Array {
  const ctHash = bytesToBase64Url(sha256(teaUtf8Encode(ciphertext)));
  return teaUtf8Encode(`herdr-tea-msg-sig-v1:${aad}:${nonce}:${ctHash}`);
}

export async function encryptTeaDmMessage(params: {
  roomId: string;
  msgId: string;
  senderKeys: TeaIdentityKeys;
  senderDeviceId: string;
  peerDhPublicKey: string;
  plaintext: string;
}): Promise<TeaCipherPayload> {
  const key = deriveDmRoomKey(params.senderKeys.dhPrivateKey, params.peerDhPublicKey, params.roomId);
  const iv = teaRandomBytes(TEA_AES_IV_BYTES);
  const aad = `dm:v1:${params.roomId}:${params.senderKeys.identityId}:${params.senderDeviceId}:${params.msgId}`;
  const ct = await aes256GcmEncrypt(key, iv, teaUtf8Encode(params.plaintext), teaUtf8Encode(aad));
  const nonce = bytesToBase64Url(iv);
  const ciphertext = bytesToBase64Url(ct);
  const sigInput = buildMessageSignatureInput(aad, nonce, ciphertext);
  const signature = bytesToBase64Url(ed25519Sign(sigInput, base64UrlToBytes(params.senderKeys.signPrivateKey)));
  return { nonce, ciphertext, signature, aad };
}

export async function decryptTeaDmMessage(params: {
  roomId: string;
  msgId: string;
  senderIdentityId: string;
  senderDeviceId: string;
  senderSignPublicKey: string;
  localDhPrivateKey: string;
  otherPartyDhPublicKey: string;
  nonce: string;
  ciphertext: string;
  signature: string;
  aad: string;
}): Promise<string | null> {
  try {
    const expectedAad = `dm:v1:${params.roomId}:${params.senderIdentityId}:${params.senderDeviceId}:${params.msgId}`;
    if (params.aad !== expectedAad) return null;
    const sigInput = buildMessageSignatureInput(params.aad, params.nonce, params.ciphertext);
    const sigOk = ed25519Verify(
      base64UrlToBytes(params.signature),
      sigInput,
      base64UrlToBytes(params.senderSignPublicKey),
    );
    if (!sigOk) return null;
    const key = deriveDmRoomKey(params.localDhPrivateKey, params.otherPartyDhPublicKey, params.roomId);
    const plain = await aes256GcmDecrypt(
      key,
      base64UrlToBytes(params.nonce),
      base64UrlToBytes(params.ciphertext),
      teaUtf8Encode(expectedAad),
    );
    return plain ? teaUtf8Decode(plain) : null;
  } catch {
    return null;
  }
}

export function generateGroupSenderKey(): Uint8Array {
  return teaRandomBytes(TEA_SENDER_KEY_BYTES);
}

export async function wrapGroupSenderKey(params: {
  roomId: string;
  keyEpoch: number;
  senderKeys: TeaIdentityKeys;
  recipientIdentityId: string;
  recipientDhPublicKey: string;
  senderKeyBytes: Uint8Array;
}): Promise<TeaSenderKeyWrapEnvelope> {
  if (params.senderKeyBytes.length !== TEA_SENDER_KEY_BYTES) {
    throw new RangeError("Group sender key must be 32 bytes");
  }
  const shared = x25519SharedSecret(
    base64UrlToBytes(params.senderKeys.dhPrivateKey),
    base64UrlToBytes(params.recipientDhPublicKey),
  );
  const wrapKey = hkdfSha256(
    shared,
    teaUtf8Encode(`herdr-tea-skwrap-salt-v1:${params.roomId}:e${params.keyEpoch}`),
    teaUtf8Encode(`herdr-tea-skwrap-v1:${params.senderKeys.identityId}:${params.recipientIdentityId}`),
    TEA_AES_KEY_BYTES,
  );
  const iv = teaRandomBytes(TEA_AES_IV_BYTES);
  const aad = `skwrap:v1:${params.roomId}:e${params.keyEpoch}:${params.senderKeys.identityId}:${params.recipientIdentityId}`;
  const ct = await aes256GcmEncrypt(wrapKey, iv, params.senderKeyBytes, teaUtf8Encode(aad));
  const nonce = bytesToBase64Url(iv);
  const ciphertext = bytesToBase64Url(ct);
  const sigInput = buildMessageSignatureInput(aad, nonce, ciphertext);
  const signature = bytesToBase64Url(ed25519Sign(sigInput, base64UrlToBytes(params.senderKeys.signPrivateKey)));
  return {
    recipientIdentityId: params.recipientIdentityId,
    nonce,
    ciphertext,
    signature,
  };
}

export async function unwrapGroupSenderKey(params: {
  roomId: string;
  keyEpoch: number;
  senderIdentityId: string;
  senderSignPublicKey: string;
  senderDhPublicKey: string;
  localIdentityId: string;
  localDhPrivateKey: string;
  wrap: TeaSenderKeyWrapEnvelope;
}): Promise<Uint8Array | null> {
  try {
    if (params.wrap.recipientIdentityId !== params.localIdentityId) return null;
    const aad = `skwrap:v1:${params.roomId}:e${params.keyEpoch}:${params.senderIdentityId}:${params.localIdentityId}`;
    const sigInput = buildMessageSignatureInput(aad, params.wrap.nonce, params.wrap.ciphertext);
    const sigOk = ed25519Verify(
      base64UrlToBytes(params.wrap.signature),
      sigInput,
      base64UrlToBytes(params.senderSignPublicKey),
    );
    if (!sigOk) return null;
    const shared = x25519SharedSecret(
      base64UrlToBytes(params.localDhPrivateKey),
      base64UrlToBytes(params.senderDhPublicKey),
    );
    const wrapKey = hkdfSha256(
      shared,
      teaUtf8Encode(`herdr-tea-skwrap-salt-v1:${params.roomId}:e${params.keyEpoch}`),
      teaUtf8Encode(`herdr-tea-skwrap-v1:${params.senderIdentityId}:${params.localIdentityId}`),
      TEA_AES_KEY_BYTES,
    );
    const plain = await aes256GcmDecrypt(
      wrapKey,
      base64UrlToBytes(params.wrap.nonce),
      base64UrlToBytes(params.wrap.ciphertext),
      teaUtf8Encode(aad),
    );
    if (!plain || plain.length !== TEA_SENDER_KEY_BYTES) return null;
    return plain;
  } catch {
    return null;
  }
}

export async function encryptTeaGroupMessage(params: {
  roomId: string;
  keyEpoch: number;
  msgId: string;
  senderKeys: TeaIdentityKeys;
  senderDeviceId: string;
  senderKeyBytes: Uint8Array;
  plaintext: string;
}): Promise<TeaCipherPayload> {
  const msgKey = hkdfSha256(
    params.senderKeyBytes,
    teaUtf8Encode(`herdr-tea-grp-salt-v1:${params.roomId}:e${params.keyEpoch}`),
    teaUtf8Encode(`herdr-tea-grp-aead-v1:${params.senderKeys.identityId}:${params.msgId}`),
    TEA_AES_KEY_BYTES,
  );
  const iv = teaRandomBytes(TEA_AES_IV_BYTES);
  const aad = `grp:v1:${params.roomId}:e${params.keyEpoch}:${params.senderKeys.identityId}:${params.senderDeviceId}:${params.msgId}`;
  const ct = await aes256GcmEncrypt(msgKey, iv, teaUtf8Encode(params.plaintext), teaUtf8Encode(aad));
  const nonce = bytesToBase64Url(iv);
  const ciphertext = bytesToBase64Url(ct);
  const sigInput = buildMessageSignatureInput(aad, nonce, ciphertext);
  const signature = bytesToBase64Url(ed25519Sign(sigInput, base64UrlToBytes(params.senderKeys.signPrivateKey)));
  return { nonce, ciphertext, signature, aad };
}

export async function decryptTeaGroupMessage(params: {
  roomId: string;
  keyEpoch: number;
  msgId: string;
  senderIdentityId: string;
  senderDeviceId: string;
  senderSignPublicKey: string;
  senderKeyBytes: Uint8Array;
  nonce: string;
  ciphertext: string;
  signature: string;
  aad: string;
}): Promise<string | null> {
  try {
    const expectedAad = `grp:v1:${params.roomId}:e${params.keyEpoch}:${params.senderIdentityId}:${params.senderDeviceId}:${params.msgId}`;
    if (params.aad !== expectedAad) return null;
    const sigInput = buildMessageSignatureInput(params.aad, params.nonce, params.ciphertext);
    const sigOk = ed25519Verify(
      base64UrlToBytes(params.signature),
      sigInput,
      base64UrlToBytes(params.senderSignPublicKey),
    );
    if (!sigOk) return null;
    const msgKey = hkdfSha256(
      params.senderKeyBytes,
      teaUtf8Encode(`herdr-tea-grp-salt-v1:${params.roomId}:e${params.keyEpoch}`),
      teaUtf8Encode(`herdr-tea-grp-aead-v1:${params.senderIdentityId}:${params.msgId}`),
      TEA_AES_KEY_BYTES,
    );
    const plain = await aes256GcmDecrypt(
      msgKey,
      base64UrlToBytes(params.nonce),
      base64UrlToBytes(params.ciphertext),
      teaUtf8Encode(expectedAad),
    );
    return plain ? teaUtf8Decode(plain) : null;
  } catch {
    return null;
  }
}

export function generateTeaMessageId(): string {
  return `tm_${bytesToBase64Url(teaRandomBytes(15))}`;
}

export function generateTeaInviteHandshakeKey(): string {
  return bytesToBase64Url(teaRandomBytes(24));
}

export interface TeaInviteAuthParams {
  identityId: string;
  signPublicKey: string;
  dhPublicKey: string;
  kind: "dm" | "group";
  roomId?: string;
}

/**
 * Computes the fragment-authenticated invite MAC binding the creator's identity keys and
 * invite scope to the client-only `#k=` handshake secret so a compromised Relay cannot
 * swap creator public keys or forge invite previews.
 */
export function computeTeaInviteHandshakeMac(handshakeKey: string, params: TeaInviteAuthParams): string {
  const keyBytes = base64UrlToBytes(handshakeKey);
  if (keyBytes.length < 12) {
    throw new Error("Invite handshake key must be at least 12 bytes");
  }
  const msg = teaUtf8Encode(
    `${TEA_INVITE_AUTH_DOMAIN}:${params.identityId}:${params.signPublicKey}:${params.dhPublicKey}:${params.kind}:${params.roomId ?? ""}`,
  );
  return bytesToBase64Url(hmacSha256(keyBytes, msg));
}

/**
 * Verifies an invite's `handshakeMac` in constant time against the `#k=` URL fragment secret.
 * Fails closed whenever `#k=` or `handshakeMac` is missing, malformed, or mismatched.
 */
export function verifyTeaInviteHandshakeMac(
  handshakeKey: string | undefined,
  expectedMac: string | undefined,
  params: TeaInviteAuthParams,
): boolean {
  if (!handshakeKey || !expectedMac) return false;
  try {
    const keyBytes = base64UrlToBytes(handshakeKey);
    const expectedBytes = base64UrlToBytes(expectedMac);
    if (keyBytes.length < 12 || expectedBytes.length !== 32) return false;
    const msg = teaUtf8Encode(
      `${TEA_INVITE_AUTH_DOMAIN}:${params.identityId}:${params.signPublicKey}:${params.dhPublicKey}:${params.kind}:${params.roomId ?? ""}`,
    );
    const actualBytes = hmacSha256(keyBytes, msg);
    return constantTimeEqual(actualBytes, expectedBytes);
  } catch {
    return false;
  }
}

/**
 * Builds a cross-platform clickable universal Tea House invite URL (`https://<relay>/tea/invite/<token>#k=<key>`),
 * falling back to `herdrpocket://tea/invite/<token>#k=<key>` only when offline or no HTTP(S) relay base URL is available.
 * The `#k=` handshake key stays strictly in the URL fragment and is never transmitted to the server.
 */
export function buildTeaUniversalInviteUrl(
  relayBaseUrl: string | null | undefined,
  token: string,
  handshakeKey: string,
): string {
  const safeToken = encodeURIComponent(token.trim());
  const safeKey = encodeURIComponent(handshakeKey.trim());
  const trimmedBase = typeof relayBaseUrl === "string" ? relayBaseUrl.trim() : "";
  if (trimmedBase && /^https?:\/\//i.test(trimmedBase)) {
    try {
      const parsed = new URL(trimmedBase);
      const cleanPath = parsed.pathname.replace(/\/+$/, "");
      return `${parsed.origin}${cleanPath}/tea/invite/${safeToken}#k=${safeKey}`;
    } catch {
      // Fall through to custom app scheme when base URL is malformed.
    }
  }
  return `herdrpocket://tea/invite/${safeToken}#k=${safeKey}`;
}

// ============================================================================
// Cross-Relay Zero-Knowledge Federation Ed25519 Primitives
// ============================================================================

export interface TeaFederationKeyPair {
  signPublicKey: string;
  signPrivateKey: string;
}

export interface TeaFederationAcceptProofInput {
  token: string;
  originRelayUrl: string;
  acceptor: {
    identityId: string;
    signPublicKey: string;
    dhPublicKey: string;
  };
  acceptorRelayUrl?: string;
  timestampMs: number;
  nonce: string;
}

export interface TeaFederationDelegationInput {
  identityId: string;
  signPublicKey: string;
  relayFedSignPublicKey: string;
  homeRelayUrl?: string;
  issuedAt: number;
}

export interface TeaFederationDelegationSigned extends TeaFederationDelegationInput {
  signature: string;
}

export interface TeaFederationHubInviteProofInput {
  creatorIdentityId: string;
  kind: "dm" | "group";
  roomId?: string;
  handshakeMac: string;
  ttlMs: number;
  timestampMs: number;
  nonce: string;
}

export interface TeaFederationRequestSignInput {
  method: string;
  pathWithQuery: string;
  bodyRaw: string;
  timestampMs: number;
  nonce: string;
}

/** Generates a persistent Ed25519 server federation keypair for a Relay instance. */
export function generateTeaFederationKeyPair(): TeaFederationKeyPair {
  const seed = teaRandomBytes(TEA_ED25519_SEED_BYTES);
  const pub = ed25519GetPublicKey(seed);
  return {
    signPublicKey: bytesToBase64Url(pub),
    signPrivateKey: bytesToBase64Url(seed),
  };
}

/** Generates a cryptographically random anti-replay nonce for federation requests and proofs. */
export function generateTeaFederationNonce(): string {
  return bytesToBase64Url(teaRandomBytes(18));
}

function buildTeaFederationAcceptPayload(input: TeaFederationAcceptProofInput): Uint8Array {
  return teaUtf8Encode(
    `herdr-tea-fed-accept-v1|${input.token}|${input.originRelayUrl}|${input.acceptor.identityId}|${input.acceptor.signPublicKey}|${input.acceptor.dhPublicKey}|${input.acceptorRelayUrl ?? ""}|${input.timestampMs}|${input.nonce}`,
  );
}

/** Signs acceptor consent & key ownership for accepting a cross-Relay invite. */
export function signTeaFederationAcceptProof(
  params: TeaFederationAcceptProofInput & { signPrivateKey: string },
): string {
  const payload = buildTeaFederationAcceptPayload(params);
  return bytesToBase64Url(ed25519Sign(payload, base64UrlToBytes(params.signPrivateKey)));
}

/** Verifies an acceptor's Ed25519 proof and confirms identityId matches its public keys. */
export function verifyTeaFederationAcceptProof(
  params: TeaFederationAcceptProofInput & { signature: string },
): boolean {
  try {
    if (!Number.isFinite(params.timestampMs) || !params.token || !params.originRelayUrl || !params.nonce) {
      return false;
    }
    if (deriveTeaIdentityId(params.acceptor.signPublicKey, params.acceptor.dhPublicKey) !== params.acceptor.identityId) {
      return false;
    }
    const payload = buildTeaFederationAcceptPayload(params);
    return ed25519Verify(
      base64UrlToBytes(params.signature),
      payload,
      base64UrlToBytes(params.acceptor.signPublicKey),
    );
  } catch {
    return false;
  }
}

function buildTeaFederationDelegationPayload(input: TeaFederationDelegationInput): Uint8Array {
  return teaUtf8Encode(
    `herdr-tea-fed-delegate-v1|${input.identityId}|${input.signPublicKey}|${input.relayFedSignPublicKey}|${input.homeRelayUrl ?? ""}|${input.issuedAt}`,
  );
}

/**
 * Signs a client-authored delegation certificate authorizing the user's Relay federation key
 * to push/pull opaque encrypted envelopes on their behalf (transport-only; zero decryption rights).
 */
export function signTeaFederationDelegation(
  params: TeaFederationDelegationInput & { signPrivateKey: string },
): TeaFederationDelegationSigned {
  const payload = buildTeaFederationDelegationPayload(params);
  const signature = bytesToBase64Url(ed25519Sign(payload, base64UrlToBytes(params.signPrivateKey)));
  return {
    identityId: params.identityId,
    signPublicKey: params.signPublicKey,
    relayFedSignPublicKey: params.relayFedSignPublicKey,
    ...(params.homeRelayUrl ? { homeRelayUrl: params.homeRelayUrl } : {}),
    issuedAt: params.issuedAt,
    signature,
  };
}

/** Verifies a client-authored Relay delegation certificate and optional expected bindings. */
export function verifyTeaFederationDelegation(
  cert: Partial<TeaFederationDelegationSigned> | null | undefined,
  expected?: {
    identityId?: string;
    signPublicKey?: string;
    relayFedSignPublicKey?: string;
  },
): boolean {
  if (!cert || typeof cert !== "object") return false;
  if (
    typeof cert.identityId !== "string" ||
    typeof cert.signPublicKey !== "string" ||
    typeof cert.relayFedSignPublicKey !== "string" ||
    typeof cert.signature !== "string" ||
    typeof cert.issuedAt !== "number" ||
    !Number.isFinite(cert.issuedAt) ||
    cert.issuedAt <= 0
  ) {
    return false;
  }
  if (expected?.identityId && cert.identityId !== expected.identityId) return false;
  if (expected?.signPublicKey && cert.signPublicKey !== expected.signPublicKey) return false;
  if (expected?.relayFedSignPublicKey && cert.relayFedSignPublicKey !== expected.relayFedSignPublicKey) return false;
  try {
    const payload = buildTeaFederationDelegationPayload({
      identityId: cert.identityId,
      signPublicKey: cert.signPublicKey,
      relayFedSignPublicKey: cert.relayFedSignPublicKey,
      homeRelayUrl: typeof cert.homeRelayUrl === "string" ? cert.homeRelayUrl : "",
      issuedAt: cert.issuedAt,
    });
    return ed25519Verify(
      base64UrlToBytes(cert.signature),
      payload,
      base64UrlToBytes(cert.signPublicKey),
    );
  } catch {
    return false;
  }
}

function buildTeaFederationHubInvitePayload(input: TeaFederationHubInviteProofInput): Uint8Array {
  return teaUtf8Encode(
    `tea-fed-hub-invite-v1|${input.creatorIdentityId}|${input.kind}|${input.roomId ?? ""}|${input.handshakeMac}|${input.ttlMs}|${input.timestampMs}|${input.nonce}`,
  );
}

/** Signs client consent to publish an ephemeral invite through a public zero-knowledge rendezvous Relay. */
export function signTeaFederationHubInviteProof(
  params: TeaFederationHubInviteProofInput & { signPrivateKey: string },
): string {
  const payload = buildTeaFederationHubInvitePayload(params);
  return bytesToBase64Url(ed25519Sign(payload, base64UrlToBytes(params.signPrivateKey)));
}

/** Verifies client consent for publishing an invite on a public zero-knowledge rendezvous Relay. */
export function verifyTeaFederationHubInviteProof(
  params: TeaFederationHubInviteProofInput & {
    creatorSignPublicKey: string;
    creatorDhPublicKey: string;
    signature: string;
  },
): boolean {
  try {
    if (!Number.isFinite(params.timestampMs) || !Number.isFinite(params.ttlMs) || !params.handshakeMac || !params.nonce) {
      return false;
    }
    if (deriveTeaIdentityId(params.creatorSignPublicKey, params.creatorDhPublicKey) !== params.creatorIdentityId) {
      return false;
    }
    const payload = buildTeaFederationHubInvitePayload(params);
    return ed25519Verify(
      base64UrlToBytes(params.signature),
      payload,
      base64UrlToBytes(params.creatorSignPublicKey),
    );
  } catch {
    return false;
  }
}

function buildTeaFederationRequestPayload(input: TeaFederationRequestSignInput): Uint8Array {
  const bodyHashHex = bytesToHex(sha256(teaUtf8Encode(input.bodyRaw)));
  return teaUtf8Encode(
    `herdr-tea-fed-http-v1|${input.method.toUpperCase()}|${input.pathWithQuery}|${bodyHashHex}|${input.timestampMs}|${input.nonce}`,
  );
}

/** Signs an outbound server-to-server federation HTTP request with the Relay's Ed25519 key. */
export function signTeaFederationRequest(
  params: TeaFederationRequestSignInput & { signPrivateKey: string },
): string {
  const payload = buildTeaFederationRequestPayload(params);
  return bytesToBase64Url(ed25519Sign(payload, base64UrlToBytes(params.signPrivateKey)));
}

/** Verifies an inbound server-to-server federation HTTP request signature. */
export function verifyTeaFederationRequest(
  params: TeaFederationRequestSignInput & { signPublicKey: string; signature: string },
): boolean {
  try {
    if (!Number.isFinite(params.timestampMs) || !params.method || !params.pathWithQuery || !params.nonce) {
      return false;
    }
    const payload = buildTeaFederationRequestPayload(params);
    return ed25519Verify(
      base64UrlToBytes(params.signature),
      payload,
      base64UrlToBytes(params.signPublicKey),
    );
  } catch {
    return false;
  }
}

/**
 * Verifies a client-authored encrypted message envelope's Ed25519 signature and AAD room binding
 * without ever decrypting the ciphertext (zero-knowledge Relay integrity check).
 */
export function verifyTeaMessageEnvelopeSignature(params: {
  roomId: string;
  kind: "dm" | "group" | "sender_key_dist";
  keyEpoch: number;
  msgId: string;
  senderIdentityId: string;
  senderDeviceId: string;
  senderSignPublicKey: string;
  nonce: string;
  ciphertext: string;
  signature: string;
  aad: string;
}): boolean {
  try {
    const expectedAad =
      params.kind === "dm"
        ? `dm:v1:${params.roomId}:${params.senderIdentityId}:${params.senderDeviceId}:${params.msgId}`
        : `grp:v1:${params.roomId}:e${params.keyEpoch}:${params.senderIdentityId}:${params.senderDeviceId}:${params.msgId}`;
    if (params.aad !== expectedAad) return false;
    const sigInput = buildMessageSignatureInput(params.aad, params.nonce, params.ciphertext);
    return ed25519Verify(
      base64UrlToBytes(params.signature),
      sigInput,
      base64UrlToBytes(params.senderSignPublicKey),
    );
  } catch {
    return false;
  }
}

/**
 * Verifies a client-authored group Sender Key wrap's Ed25519 signature without unwrapping it.
 */
export function verifyTeaSenderKeyWrapSignature(params: {
  roomId: string;
  keyEpoch: number;
  senderIdentityId: string;
  senderSignPublicKey: string;
  wrap: TeaSenderKeyWrapEnvelope;
}): boolean {
  try {
    if (!params.wrap?.recipientIdentityId) return false;
    const aad = `skwrap:v1:${params.roomId}:e${params.keyEpoch}:${params.senderIdentityId}:${params.wrap.recipientIdentityId}`;
    const sigInput = buildMessageSignatureInput(aad, params.wrap.nonce, params.wrap.ciphertext);
    return ed25519Verify(
      base64UrlToBytes(params.wrap.signature),
      sigInput,
      base64UrlToBytes(params.senderSignPublicKey),
    );
  } catch {
    return false;
  }
}
