/**
 * Hermes CSPRNG polyfill for React Native (iOS / Android).
 *
 * React Native Hermes does not ship WebCrypto `globalThis.crypto.getRandomValues` by default.
 * Cryptographic primitives in `@herdr-pocket/protocol` (`teaRandomBytes`, Ed25519/X25519 keygen,
 * PBKDF2 salts, AES-256-GCM IVs, invite tokens) and `@noble/ciphers` require a real OS CSPRNG.
 *
 * Security & Zero-Dep invariants:
 * - Binds first-party `PocketNative.randomBytes` (`SecRandomCopyBytes` on iOS,
 *   `java.security.SecureRandom` on Android) or optional `ExpoCrypto.getRandomValues` when
 *   `globalThis.crypto.getRandomValues` is absent — adding ZERO extra npm/pod dependencies.
 * - Enforces W3C WebCrypto's strict 9 integer TypedArray allowlist and `QuotaExceededError`
 *   ceiling (65,536 bytes per call).
 * - NEVER falls back to `Math.random()` or any deterministic PRNG.
 * - Fails closed with an explicit error if no native OS CSPRNG is available or returns short data.
 */
import { requireOptionalNativeModule } from "expo";

/** WebCrypto `getRandomValues` single-call byte ceiling (64 KiB per W3C spec). */
export const MOBILE_CRYPTO_MAX_CHUNK_BYTES = 65_536;

/** RFC 4122 UUIDv4 byte length (128 bits). */
const UUID_V4_BYTE_LENGTH = 16;

export type MobileCryptoIntegerTypedArray =
  | Int8Array
  | Uint8Array
  | Uint8ClampedArray
  | Int16Array
  | Uint16Array
  | Int32Array
  | Uint32Array
  | BigInt64Array
  | BigUint64Array;

export interface MobileCsprngProvider {
  /** Native byte-array OS CSPRNG (e.g. `PocketNative.randomBytes`). */
  randomBytes?: (length: number) => Uint8Array | ArrayBufferView | ArrayBuffer;
  /** In-place TypedArray OS CSPRNG (e.g. `ExpoCrypto.getRandomValues`). */
  getRandomValues?: <T extends MobileCryptoIntegerTypedArray>(typedArray: T) => T;
  /** Optional native UUIDv4 generator. */
  randomUUID?: () => string;
  /** Optional native background-thread RFC 2898 PBKDF2-HMAC-SHA256 bridge (`PocketNative.pbkdf2Sha256`). */
  readonly supportsNativePbkdf2Sha256?: boolean;
  pbkdf2Sha256?: (password: Uint8Array, salt: Uint8Array, iterations: number, dkLen: number) => Promise<Uint8Array | ArrayBufferView | ArrayBuffer>;
}

export interface InstallMobileCryptoPolyfillOptions {
  /** Global object to inspect/patch (defaults to `globalThis`). */
  target?: Record<string, unknown>;
  /**
   * Optional CSPRNG provider override (used by Hermes-simulation tests).
   * Passing `null` explicitly simulates an environment with NO native OS CSPRNG.
   */
  provider?: MobileCsprngProvider | null;
}

export interface InstallMobileCryptoPolyfillResult {
  installed: boolean;
  source: "existing" | "pocket-native" | "expo-crypto";
}

type CryptoLike = {
  getRandomValues?: <T extends ArrayBufferView>(typedArray: T) => T;
  randomUUID?: () => string;
  [key: string]: unknown;
};

type ExpoNativeModulesGlobal = {
  expo?: {
    modules?: {
      PocketNative?: MobileCsprngProvider | null;
      ExpoCrypto?: MobileCsprngProvider | null;
    };
  };
};

function isSupportedIntegerTypedArray(value: unknown): value is MobileCryptoIntegerTypedArray {
  if (
    value instanceof Int8Array ||
    value instanceof Uint8Array ||
    value instanceof Uint8ClampedArray ||
    value instanceof Int16Array ||
    value instanceof Uint16Array ||
    value instanceof Int32Array ||
    value instanceof Uint32Array
  ) {
    return true;
  }
  if (typeof BigInt64Array === "function" && value instanceof BigInt64Array) {
    return true;
  }
  if (typeof BigUint64Array === "function" && value instanceof BigUint64Array) {
    return true;
  }
  return false;
}

function createQuotaExceededError(byteLength: number): Error {
  const message = `crypto.getRandomValues byteLength (${byteLength}) exceeds WebCrypto limit (${MOBILE_CRYPTO_MAX_CHUNK_BYTES})`;
  if (typeof DOMException === "function") {
    return new DOMException(message, "QuotaExceededError");
  }
  const err = new Error(message);
  err.name = "QuotaExceededError";
  return err;
}

function normalizeBytes(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array) return value;
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value);
  }
  return null;
}

function formatUuidV4FromBytes(bytes: Uint8Array): string {
  // Set RFC 4122 version (4) and variant (10xx) bits.
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex: string[] = [];
  for (let i = 0; i < UUID_V4_BYTE_LENGTH; i += 1) {
    hex.push(bytes[i]!.toString(16).padStart(2, "0"));
  }
  return `${hex.slice(0, 4).join("")}-${hex.slice(4, 6).join("")}-${hex.slice(6, 8).join("")}-${hex.slice(8, 10).join("")}-${hex.slice(10, 16).join("")}`;
}

function attachCryptoObject(target: Record<string, unknown>, value: CryptoLike): void {
  const desc = Object.getOwnPropertyDescriptor(target, "crypto");
  if (!desc || desc.configurable) {
    Object.defineProperty(target, "crypto", {
      value,
      writable: true,
      configurable: true,
      enumerable: true,
    });
    return;
  }
  target.crypto = value;
}

function tryAttachCryptoMethod<K extends "getRandomValues" | "randomUUID">(
  cryptoObj: CryptoLike,
  key: K,
  fn: CryptoLike[K],
): boolean {
  const desc = Object.getOwnPropertyDescriptor(cryptoObj, key);
  if (desc) {
    if (!desc.configurable && !desc.writable) return false;
  } else if (!Object.isExtensible(cryptoObj)) {
    return false;
  }
  try {
    if (!desc || desc.configurable) {
      Object.defineProperty(cryptoObj, key, {
        value: fn,
        writable: true,
        configurable: true,
        enumerable: true,
      });
    } else {
      cryptoObj[key] = fn;
    }
    return true;
  } catch {
    return false;
  }
}

function resolveDefaultNativeCsprng(): {
  provider: MobileCsprngProvider;
  source: "pocket-native" | "expo-crypto";
} | null {
  const expoModules = (globalThis as unknown as ExpoNativeModulesGlobal).expo?.modules;

  // 1. Prefer first-party PocketNative OS CSPRNG (iOS SecRandomCopyBytes / Android SecureRandom).
  let pocketNative: MobileCsprngProvider | null = expoModules?.PocketNative ?? null;
  if (!pocketNative) {
    try {
      pocketNative = requireOptionalNativeModule<MobileCsprngProvider>("PocketNative");
    } catch {
      pocketNative = null;
    }
  }
  if (pocketNative && typeof pocketNative.randomBytes === "function") {
    if (pocketNative.supportsNativePbkdf2Sha256 !== false && typeof pocketNative.pbkdf2Sha256 === "function") {
      const boundPbkdf2 = pocketNative.pbkdf2Sha256.bind(pocketNative);
      (globalThis as Record<string, unknown>).__pocketNativePbkdf2Sha256 = boundPbkdf2;
    }
    return { provider: pocketNative, source: "pocket-native" };
  }

  // 2. Fallback to optional ExpoCrypto native module if present in the host runtime.
  let expoCrypto: MobileCsprngProvider | null = expoModules?.ExpoCrypto ?? null;
  if (!expoCrypto) {
    try {
      expoCrypto = requireOptionalNativeModule<MobileCsprngProvider>("ExpoCrypto");
    } catch {
      expoCrypto = null;
    }
  }
  if (expoCrypto && typeof expoCrypto.getRandomValues === "function") {
    return { provider: expoCrypto, source: "expo-crypto" };
  }

  return null;
}

/**
 * Ensures `target.crypto.getRandomValues` is backed by a real OS CSPRNG.
 *
 * - Returns `{ installed: false, source: "existing" }` when WebCrypto `getRandomValues` is
 *   already present (Node.js, browsers, newer JS engines), opportunistically filling missing
 *   `randomUUID` from the existing `getRandomValues`.
 * - Binds `PocketNative.randomBytes` (iOS `SecRandomCopyBytes` / Android `SecureRandom`) or
 *   optional `ExpoCrypto.getRandomValues` when missing (React Native Hermes on iOS/Android).
 * - Replaces frozen empty `target.crypto` objects cleanly rather than failing with extensibility errors.
 * - Throws fail-closed when neither WebCrypto nor a native OS CSPRNG is available.
 */
export function installMobileCryptoPolyfill(
  options?: InstallMobileCryptoPolyfillOptions,
): InstallMobileCryptoPolyfillResult {
  const target = options?.target ?? (globalThis as unknown as Record<string, unknown>);
  const existingCrypto = target.crypto as CryptoLike | undefined;

  if (existingCrypto && typeof existingCrypto.getRandomValues === "function") {
    if (typeof existingCrypto.randomUUID !== "function") {
      const existingGetRandomValues = existingCrypto.getRandomValues.bind(existingCrypto);
      const fallbackRandomUUID = () =>
        formatUuidV4FromBytes(existingGetRandomValues(new Uint8Array(UUID_V4_BYTE_LENGTH)));
      if (!tryAttachCryptoMethod(existingCrypto, "randomUUID", fallbackRandomUUID)) {
        try {
          attachCryptoObject(target, {
            ...existingCrypto,
            getRandomValues: existingGetRandomValues,
            randomUUID: fallbackRandomUUID,
          });
        } catch {
          // Non-configurable frozen host `crypto` already provides `getRandomValues`; leave intact.
        }
      }
    }
    return { installed: false, source: "existing" };
  }

  let resolvedProvider: MobileCsprngProvider | null = null;
  let resolvedSource: "pocket-native" | "expo-crypto" = "pocket-native";

  if (options && Object.prototype.hasOwnProperty.call(options, "provider")) {
    resolvedProvider = options.provider ?? null;
    resolvedSource =
      resolvedProvider && typeof resolvedProvider.randomBytes === "function"
        ? "pocket-native"
        : "expo-crypto";
  } else {
    const discovered = resolveDefaultNativeCsprng();
    if (discovered) {
      resolvedProvider = discovered.provider;
      resolvedSource = discovered.source;
    }
  }

  const nativeRandomBytes = resolvedProvider?.randomBytes;
  const nativeGetRandomValues = resolvedProvider?.getRandomValues;
  const hasRandomBytes = typeof nativeRandomBytes === "function";
  const hasGetRandomValues = typeof nativeGetRandomValues === "function";

  if (!hasRandomBytes && !hasGetRandomValues) {
    throw new Error(
      "Cryptographically secure random generator (PocketNative.randomBytes / ExpoCrypto.getRandomValues) is unavailable; refusing insecure fallback",
    );
  }

  const boundGetRandomValues = <T extends ArrayBufferView>(typedArray: T): T => {
    if (!isSupportedIntegerTypedArray(typedArray)) {
      throw new TypeError("crypto.getRandomValues requires a W3C integer TypedArray");
    }
    if (typedArray.byteLength > MOBILE_CRYPTO_MAX_CHUNK_BYTES) {
      throw createQuotaExceededError(typedArray.byteLength);
    }
    if (typedArray.byteLength === 0) {
      return typedArray;
    }

    if (hasRandomBytes) {
      const raw = nativeRandomBytes!.call(resolvedProvider, typedArray.byteLength);
      const bytes = normalizeBytes(raw);
      if (!bytes || bytes.byteLength !== typedArray.byteLength) {
        throw new Error(
          `Native OS CSPRNG returned invalid byte length (expected ${typedArray.byteLength}, got ${bytes?.byteLength ?? 0})`,
        );
      }
      const dst = new Uint8Array(typedArray.buffer, typedArray.byteOffset, typedArray.byteLength);
      dst.set(bytes);
      return typedArray;
    }

    const filled = nativeGetRandomValues!.call(
      resolvedProvider,
      typedArray as unknown as MobileCryptoIntegerTypedArray,
    );
    if (filled !== undefined && filled !== null && (filled as unknown) !== (typedArray as unknown)) {
      const src = normalizeBytes(filled);
      const dst = new Uint8Array(typedArray.buffer, typedArray.byteOffset, typedArray.byteLength);
      if (!src || src.byteLength !== dst.byteLength) {
        throw new Error(
          `Native OS CSPRNG returned invalid byte length (expected ${dst.byteLength}, got ${src?.byteLength ?? 0})`,
        );
      }
      dst.set(src);
    }
    return typedArray;
  };

  const nativeRandomUUID = resolvedProvider?.randomUUID;
  const boundRandomUUID =
    typeof nativeRandomUUID === "function"
      ? () => nativeRandomUUID.call(resolvedProvider)
      : () => formatUuidV4FromBytes(boundGetRandomValues(new Uint8Array(UUID_V4_BYTE_LENGTH)));

  if (existingCrypto && typeof existingCrypto === "object") {
    const attachedGrv = tryAttachCryptoMethod(existingCrypto, "getRandomValues", boundGetRandomValues);
    const hasUuid = typeof existingCrypto.randomUUID === "function";
    const attachedUuid = hasUuid || tryAttachCryptoMethod(existingCrypto, "randomUUID", boundRandomUUID);
    if (!attachedGrv || !attachedUuid) {
      attachCryptoObject(target, {
        ...existingCrypto,
        getRandomValues: boundGetRandomValues,
        randomUUID: hasUuid ? existingCrypto.randomUUID : boundRandomUUID,
      });
    }
  } else {
    attachCryptoObject(target, {
      getRandomValues: boundGetRandomValues,
      randomUUID: boundRandomUUID,
    });
  }

  return { installed: true, source: resolvedSource };
}

// Side-effect entry: bind native OS CSPRNG before `@herdr-pocket/protocol` or `@noble/ciphers` load.
// Fail closed on missing native CSPRNG (leave `globalThis.crypto.getRandomValues` uninstalled rather
// than ever falling back to `Math.random()`).
try {
  installMobileCryptoPolyfill();
} catch {
  // Intentionally keep fail-closed state so non-crypto screens can boot while E2EE callers throw.
}
