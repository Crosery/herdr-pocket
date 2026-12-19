import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

describe("mobile uiStateSync store compatibility & tabs layout zero-allocation invariants", () => {
  it("uiStateSync.ts avoids hard named import of safeAsyncStorage so minimal ./store mocks link cleanly", () => {
    const src = readFileSync(new URL("../src/lib/uiStateSync.ts", import.meta.url), "utf8");
    assert.equal(
      /import\s*\{[^}]*\bsafeAsyncStorage\b[^}]*\}\s*from\s*["']\.\/store["']/.test(src),
      false,
      "uiStateSync.ts must not bind safeAsyncStorage as a hard named ESM import from ./store",
    );
    assert.match(
      src,
      /import\s+\*\s+as\s+\w+\s+from\s+["']\.\/store["']/,
      "uiStateSync.ts must namespace-import ./store and fall back safely when safeAsyncStorage is omitted in test mocks",
    );
    assert.match(
      src,
      /fallbackMemoryStorage/,
      "uiStateSync.ts must provide an in-memory fallback storage when mocked ./store omits safeAsyncStorage",
    );
  });

  it("tabs _layout.tsx keeps zero-allocation agent lookup without importing or calling allAgents()", () => {
    const src = readFileSync(new URL("../src/app/(tabs)/_layout.tsx", import.meta.url), "utf8");
    assert.equal(
      src.includes("allAgents("),
      false,
      "(tabs)/_layout.tsx must not call allAgents(...) to avoid per-render array allocations",
    );
    assert.equal(
      /\ballAgents\b/.test(src),
      false,
      "(tabs)/_layout.tsx must not import allAgents from ../../lib/store",
    );
    assert.match(
      src,
      /function\s+hasAgentKey\s*\(/,
      "(tabs)/_layout.tsx must check pendingRemoteFocus.selectedAgentKey via zero-allocation hasAgentKey()",
    );
  });
});
