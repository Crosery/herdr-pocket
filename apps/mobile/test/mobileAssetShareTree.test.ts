import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

describe("Mobile AssetShareTree Guardrails & Parity", () => {
  const srcPath = new URL("../src/components/MobileAssetShareTree.tsx", import.meta.url);
  const src = readFileSync(srcPath, "utf8");

  it("uses pure-JS @casl/ability (zero WASM imports on Hermes)", () => {
    assert.ok(src.includes('from "@casl/ability"'));
    assert.equal(src.includes("cedar-wasm"), false);
    assert.equal(src.includes("__caslSubjectType__"), false);
    assert.ok(src.includes("caslSubject("));
  });

  it("avoids Alert.alert and emojis while providing reversible diff pill copy", () => {
    assert.equal(src.includes("Alert.alert"), false);
    assert.equal(/\p{Extended_Pictographic}/u.test(src), false);
    assert.ok(src.includes("应用并签发加密密钥"));
    assert.ok(src.includes("重置草稿"));
    assert.ok(src.includes('accessibilityRole="checkbox"'));
  });
});
