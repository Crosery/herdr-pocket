import assert from "node:assert/strict";
import crypto from "node:crypto";
import test, { describe } from "node:test";
import {
  PBKDF2_ASYNC_YIELD_CHUNK_ITERATIONS,
  generateTeaIdentityKeys,
  openTeaDeviceVault,
  pbkdf2Sha256,
  pbkdf2Sha256AsyncChunked,
  pbkdf2Sha256Pure,
  sealTeaDeviceVault,
  setNativePbkdf2Sha256Provider,
  sha256,
  teaUtf8Encode,
} from "../src/index.ts";

function toHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

function withNoWebCryptoSubtle<T>(fn: () => Promise<T>): Promise<T> {
  const originalCrypto = globalThis.crypto;
  const patchedCrypto = {
    getRandomValues: originalCrypto.getRandomValues.bind(originalCrypto),
    randomUUID: originalCrypto.randomUUID?.bind(originalCrypto),
  };
  Object.defineProperty(globalThis, "crypto", {
    value: patchedCrypto,
    writable: true,
    configurable: true,
  });
  return fn().finally(() => {
    Object.defineProperty(globalThis, "crypto", {
      value: originalCrypto,
      writable: true,
      configurable: true,
    });
  });
}

describe("Tea House PBKDF2-HMAC-SHA256 non-blocking native + cooperative chunked derivation", () => {
  test("pbkdf2Sha256AsyncChunked matches pbkdf2Sha256Pure and Node crypto.pbkdf2Sync bit-for-bit across edge inputs", async () => {
    const vectors: Array<{ pw: Uint8Array; salt: Uint8Array; iter: number; dkLen: number }> = [
      { pw: teaUtf8Encode("password"), salt: teaUtf8Encode("salt"), iter: 1, dkLen: 32 },
      { pw: teaUtf8Encode("password"), salt: teaUtf8Encode("salt"), iter: 2, dkLen: 32 },
      { pw: teaUtf8Encode("password"), salt: teaUtf8Encode("salt"), iter: 4096, dkLen: 32 },
      { pw: teaUtf8Encode("密码-🚀-non-ascii"), salt: teaUtf8Encode("盐值-salt"), iter: 2500, dkLen: 48 },
      { pw: new Uint8Array(0), salt: teaUtf8Encode("empty-pw-salt"), iter: 500, dkLen: 32 },
      { pw: teaUtf8Encode("a".repeat(90)), salt: new Uint8Array(0), iter: 500, dkLen: 64 },
    ];

    for (const v of vectors) {
      const expected = crypto.pbkdf2Sync(v.pw, v.salt, v.iter, v.dkLen, "sha256");
      const pure = pbkdf2Sha256Pure(v.pw, v.salt, v.iter, v.dkLen);
      const chunked = await pbkdf2Sha256AsyncChunked(sha256, v.pw, v.salt, v.iter, v.dkLen, 400);
      assert.equal(toHex(pure), expected.toString("hex"));
      assert.equal(toHex(chunked), expected.toString("hex"));
    }
  });

  test("cooperative chunked fallback yields to macrotasks on Hermes (no crypto.subtle) instead of starving UI taps", async () => {
    assert.ok(PBKDF2_ASYNC_YIELD_CHUNK_ITERATIONS >= 250 && PBKDF2_ASYNC_YIELD_CHUNK_ITERATIONS <= 5_000);
    await withNoWebCryptoSubtle(async () => {
      setNativePbkdf2Sha256Provider(null);
      let macrotaskTicksDuringDerive = 0;
      let finished = false;
      const timer = setInterval(() => {
        if (!finished) macrotaskTicksDuringDerive += 1;
      }, 0);
      try {
        const derived = await pbkdf2Sha256(
          teaUtf8Encode("hermes-vault-secret-0123456789"),
          teaUtf8Encode("hermes-salt"),
          PBKDF2_ASYNC_YIELD_CHUNK_ITERATIONS * 4,
          32,
        );
        finished = true;
        const expected = crypto.pbkdf2Sync(
          "hermes-vault-secret-0123456789",
          "hermes-salt",
          PBKDF2_ASYNC_YIELD_CHUNK_ITERATIONS * 4,
          32,
          "sha256",
        );
        assert.equal(toHex(derived), expected.toString("hex"));
        assert.ok(
          macrotaskTicksDuringDerive >= 2,
          `expected cooperative yields to run pending macrotasks during derivation, got ${macrotaskTicksDuringDerive}`,
        );
      } finally {
        clearInterval(timer);
      }
    });
  });

  test("native background PBKDF2 provider takes precedence when crypto.subtle is absent and fails safely to chunked fallback on error", async () => {
    await withNoWebCryptoSubtle(async () => {
      let nativeCalls = 0;
      setNativePbkdf2Sha256Provider(async (pw, salt, iter, dkLen) => {
        nativeCalls += 1;
        return new Uint8Array(crypto.pbkdf2Sync(pw, salt, iter, dkLen, "sha256"));
      });
      try {
        const keys = generateTeaIdentityKeys();
        const secret = "client-only-vault-secret-0123456789abcdef";
        const sealed = await sealTeaDeviceVault(secret, "acct-1", keys, 1);
        const opened = await openTeaDeviceVault(secret, "acct-1", sealed);
        assert.equal(nativeCalls, 2, "both seal and open must invoke native async PBKDF2 when crypto.subtle is absent");
        assert.deepEqual(opened, keys);

        // Native error or truncated return falls back transparently without corrupting vault derivation
        setNativePbkdf2Sha256Provider(async () => new Uint8Array(4));
        const fallbackRes = await pbkdf2Sha256(teaUtf8Encode("pw"), teaUtf8Encode("salt"), 300, 32);
        assert.equal(
          toHex(fallbackRes),
          crypto.pbkdf2Sync("pw", "salt", 300, 32, "sha256").toString("hex"),
        );

        setNativePbkdf2Sha256Provider(async () => {
          throw new Error("simulated native module failure");
        });
        const fallbackErrRes = await pbkdf2Sha256(teaUtf8Encode("pw"), teaUtf8Encode("salt"), 300, 32);
        assert.equal(
          toHex(fallbackErrRes),
          crypto.pbkdf2Sync("pw", "salt", 300, 32, "sha256").toString("hex"),
        );
      } finally {
        setNativePbkdf2Sha256Provider(null);
      }
    });
  });
});
