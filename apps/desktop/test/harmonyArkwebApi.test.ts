import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const INDEX_ETS_PATH = path.join(REPO_ROOT, "apps/harmony/entry/src/main/ets/pages/Index.ets");

test("HarmonyOS ArkWeb Index.ets chains real WebAttribute.onRenderExited (never nonexistent .onRenderProcessExited) and wires crash recovery", () => {
  const src = readFileSync(INDEX_ETS_PATH, "utf8");
  const webIdx = src.indexOf("Web({");
  assert.ok(webIdx >= 0, "expected Web({...}) declaration in Index.ets");
  const webBlock = src.slice(webIdx);

  // ArkTS WebAttribute exposes `.onRenderExited(...)`; chaining `.onRenderProcessExited(...)` on Web()
  // fails ArkTS compilation (10505001) and cascades arkts-no-any-unknown across downstream callbacks.
  assert.equal(
    /^\s*\.onRenderProcessExited\s*\(/m.test(webBlock),
    false,
    "Index.ets must not chain nonexistent .onRenderProcessExited(...) on Web() — use .onRenderExited(...)",
  );
  assert.equal(
    /^\s*\.onRenderExited\s*\(/m.test(webBlock),
    true,
    "Index.ets Web() must register real ArkUI .onRenderExited(...) handler",
  );
  assert.equal(
    /^\s*\.onErrorReceive\s*\(/m.test(webBlock),
    true,
    "Index.ets Web() must register real ArkUI .onErrorReceive(...) handler",
  );

  // Ensure .onRenderExited invokes recovery (directly or via onRenderProcessExited -> scheduleWebRecovery).
  const renderExitMatch = /\.onRenderExited\s*\(([\s\S]*?)\)\s*\n\s*\.onErrorReceive/.exec(webBlock);
  assert.ok(renderExitMatch, "expected .onRenderExited(...) body before .onErrorReceive");
  assert.match(
    renderExitMatch[1] ?? "",
    /this\.(?:onRenderProcessExited|scheduleWebRecovery)\s*\(/,
    ".onRenderExited handler must trigger web recovery",
  );
  assert.match(
    src,
    /private\s+scheduleWebRecovery\s*\(\s*\)\s*:\s*void/,
    "Index.ets must define explicitly typed scheduleWebRecovery(): void",
  );
});
