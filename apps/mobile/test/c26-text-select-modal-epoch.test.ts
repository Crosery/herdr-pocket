import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("c26 MobileTextSelectModal fences late async clipboard resolve/reject with selectionEpochRef", () => {
  const src = readFileSync(new URL("../src/components/MobileTextSelectModal.tsx", import.meta.url), "utf8");
  assert.ok(src.includes("selectionEpochRef = useRef(0)"));
  assert.ok(src.includes("const epoch = selectionEpochRef.current"));
  assert.ok(src.includes("if (selectionEpochRef.current !== epoch) return;"));
  assert.ok(src.includes("selectionEpochRef.current += 1;"));
});
