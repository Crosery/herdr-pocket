import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { resolvePortalRotateTransform } from "../src/lib/portalRotateTransform.ts";

describe("T-035: MobilePortalModal landscape->portrait rotation transform reset", () => {
  it("resets transform to an explicit empty array [] instead of undefined (prevents RN Fabric processTransform null crash)", () => {
    const landscape = resolvePortalRotateTransform(true);
    assert.deepEqual(landscape, [{ rotate: "90deg" }]);

    const portrait = resolvePortalRotateTransform(false);
    assert.equal(Array.isArray(portrait), true, "portrait transform must always be an Array");
    assert.deepEqual(portrait, [], "portrait transform must explicitly reset to [] instead of undefined/null");
  });
});
