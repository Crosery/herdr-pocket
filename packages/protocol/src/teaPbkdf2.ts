/**
 * Non-blocking RFC 2898 PBKDF2-HMAC-SHA256 derivation for multi-device Tea House key vaults.
 *
 * Resolution priority:
 * 1. WebCrypto `globalThis.crypto.subtle` (hardware-accelerated async on Desktop / Node / Browsers).
 * 2. Native OS background-thread PBKDF2 (`PocketNative.pbkdf2Sha256` via iOS CommonCrypto /
 *    Android BoringSSL HmacSHA256, or explicit `setNativePbkdf2Sha256Provider`), blocking JS for 0ms.
 * 3. Cooperative chunked pure-TS PBKDF2-HMAC-SHA256 yielding to the event loop between small batches
 *    so legacy mobile binaries without native PBKDF2 NEVER freeze the Hermes JS thread for ~4 seconds.
 */

export type NativePbkdf2Sha256Provider = (
  password: Uint8Array,
  salt: Uint8Array,
  iterations: number,
  dkLen: number,
) => Promise<Uint8Array | ArrayBufferView | ArrayBuffer>;

/**
 * Pure-TS fallback iterations executed per cooperative event-loop slice (~20–35ms on Hermes),
 * preventing multi-second UI freezes while keeping total derivation overhead minimal.
 */
export const PBKDF2_ASYNC_YIELD_CHUNK_ITERATIONS = 1_000;

type ExpoPocketNativePbkdf2Global = {
  __pocketNativePbkdf2Sha256?: NativePbkdf2Sha256Provider | null;
  expo?: {
    modules?: {
      PocketNative?: {
        readonly supportsNativePbkdf2Sha256?: boolean;
        pbkdf2Sha256?: NativePbkdf2Sha256Provider;
      } | null;
    };
  };
};

let nativePbkdf2Provider: NativePbkdf2Sha256Provider | null = null;

/** Registers (or clears) a native background-thread PBKDF2-HMAC-SHA256 implementation. */
export function setNativePbkdf2Sha256Provider(provider: NativePbkdf2Sha256Provider | null): void {
  nativePbkdf2Provider = provider;
}

/** Returns the explicitly registered native PBKDF2 provider, if any. */
export function getNativePbkdf2Sha256Provider(): NativePbkdf2Sha256Provider | null {
  return nativePbkdf2Provider;
}

function normalizeDerivedBytes(value: unknown, expectedLen: number): Uint8Array | null {
  let bytes: Uint8Array | null = null;
  if (value instanceof Uint8Array) {
    bytes = value;
  } else if (ArrayBuffer.isView(value)) {
    bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  } else if (value instanceof ArrayBuffer) {
    bytes = new Uint8Array(value);
  }
  if (!bytes || bytes.byteLength !== expectedLen) return null;
  return bytes;
}

function resolveNativePbkdf2Provider(): NativePbkdf2Sha256Provider | null {
  if (nativePbkdf2Provider) return nativePbkdf2Provider;
  const g = globalThis as unknown as ExpoPocketNativePbkdf2Global;
  if (typeof g.__pocketNativePbkdf2Sha256 === "function") {
    return g.__pocketNativePbkdf2Sha256;
  }
  const mod = g.expo?.modules?.PocketNative;
  if (mod && mod.supportsNativePbkdf2Sha256 !== false && typeof mod.pbkdf2Sha256 === "function") {
    return (pw, salt, iter, len) => mod.pbkdf2Sha256!(pw, salt, iter, len);
  }
  return null;
}

function yieldMacrotask(): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
}

/**
 * Cooperative async pure-TS RFC 2898 PBKDF2-HMAC-SHA256 fallback (bit-identical to `pbkdf2Sha256Pure`).
 * Yields to the event loop every `chunkSize` iterations so UI taps & animations never stall.
 */
export async function pbkdf2Sha256AsyncChunked(
  sha256Fn: (data: Uint8Array) => Uint8Array,
  password: Uint8Array,
  salt: Uint8Array,
  iterations: number,
  dkLen: number,
  chunkSize: number = PBKDF2_ASYNC_YIELD_CHUNK_ITERATIONS,
): Promise<Uint8Array> {
  if (!Number.isInteger(iterations) || iterations < 1) {
    throw new RangeError("PBKDF2 iterations must be a positive integer");
  }
  if (!Number.isInteger(dkLen) || dkLen < 1) {
    throw new RangeError("PBKDF2 dkLen must be a positive integer");
  }
  const safeChunk = Math.max(1, Math.floor(Number.isFinite(chunkSize) ? chunkSize : PBKDF2_ASYNC_YIELD_CHUNK_ITERATIONS));
  const blockSize = 64;
  const kBlock = new Uint8Array(blockSize);
  if (password.length > blockSize) {
    kBlock.set(sha256Fn(password));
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
    const inner = sha256Fn(innerBuf);
    outerBuf.set(inner, blockSize);
    return sha256Fn(outerBuf);
  };

  const blocks = Math.ceil(dkLen / 32);
  const out = new Uint8Array(dkLen);
  const firstInput = new Uint8Array(blockSize + salt.length + 4);
  firstInput.set(iPad, 0);
  firstInput.set(salt, blockSize);

  let off = 0;
  let sinceYield = 0;
  for (let blockIdx = 1; blockIdx <= blocks; blockIdx += 1) {
    const pos = blockSize + salt.length;
    firstInput[pos] = (blockIdx >>> 24) & 0xff;
    firstInput[pos + 1] = (blockIdx >>> 16) & 0xff;
    firstInput[pos + 2] = (blockIdx >>> 8) & 0xff;
    firstInput[pos + 3] = blockIdx & 0xff;

    const firstInner = sha256Fn(firstInput);
    outerBuf.set(firstInner, blockSize);
    let u = sha256Fn(outerBuf);
    const t = new Uint8Array(u);
    sinceYield += 1;

    for (let iter = 2; iter <= iterations; iter += 1) {
      if (sinceYield >= safeChunk) {
        sinceYield = 0;
        await yieldMacrotask();
      }
      u = hmac32(u);
      for (let j = 0; j < 32; j += 1) {
        t[j] = t[j]! ^ u[j]!;
      }
      sinceYield += 1;
    }
    const take = Math.min(32, dkLen - off);
    out.set(t.subarray(0, take), off);
    off += take;
  }
  return out;
}

/**
 * Derives an RFC 2898 PBKDF2-HMAC-SHA256 key without ever blocking the JS main thread:
 * WebCrypto `crypto.subtle` -> Native OS background PBKDF2 -> Cooperative chunked pure-TS fallback.
 */
export async function derivePbkdf2Sha256Async(
  sha256Fn: (data: Uint8Array) => Uint8Array,
  password: Uint8Array,
  salt: Uint8Array,
  iterations: number,
  dkLen: number,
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
      // Fall through to native background PBKDF2 or cooperative chunked fallback.
    }
  }
  const nativeFn = resolveNativePbkdf2Provider();
  if (nativeFn) {
    try {
      const derived = normalizeDerivedBytes(await nativeFn(password, salt, iterations, dkLen), dkLen);
      if (derived) return derived;
    } catch {
      // Fall through cleanly to cooperative chunked pure-TS derivation.
    }
  }
  return pbkdf2Sha256AsyncChunked(sha256Fn, password, salt, iterations, dkLen);
}
