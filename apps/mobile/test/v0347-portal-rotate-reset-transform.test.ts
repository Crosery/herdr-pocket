import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

describe("T-035: MobilePortalModal landscape->portrait rotation transform reset", () => {
  it("resets transform to an explicit empty array [] instead of undefined (prevents RN Fabric processTransform null crash)", () => {
    const src = readFileSync(new URL("../src/components/MobilePortalModal.tsx", import.meta.url), "utf8");
    assert.match(
      src,
      /transform:\s*rotated\s*\?\s*\[\{\s*rotate:\s*"90deg"\s*\}\]\s*:\s*\[\]/,
      "rotated stage transform must explicitly reset to [] when returning to portrait",
    );
    assert.doesNotMatch(
      src,
      /transform:\s*[^,\n]*\?\s*\[[^\]]*\]\s*:\s*undefined/,
      "no conditional transform style in MobilePortalModal may reset to undefined",
    );
  });
});
