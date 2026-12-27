import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { test } from "node:test";
import ts from "typescript";
import { shouldAutoFocusPaneTarget } from "../src/lib/focusGuard.ts";
import { overlayStore } from "../src/lib/overlayStore.ts";

test("native layers, dialogs and focus policy observe the same overlay depth", async t => {
  // Compile the actual UI entry point, including its imports. Do not substitute
  // the overlay store, React or a fake dialog module.
  const loader = registerHooks({
    load(url, context, next) {
      if (!url.endsWith(".tsx")) return next(url, context);
      const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
        fileName: new URL(url).pathname,
        compilerOptions: {
          target: ts.ScriptTarget.ESNext,
          module: ts.ModuleKind.ESNext,
          jsx: ts.JsxEmit.ReactJSX,
        },
      });
      return { format: "module", source: outputText, shortCircuit: true };
    },
  });
  t.after(() => loader.deregister());
  const ui = await import("../src/components/PocketUI.tsx");
  assert.strictEqual(ui.overlayStore, overlayStore);
  const prev = overlayStore.get();
  const events: number[] = [];
  const unsubscribe = overlayStore.subscribe(() => events.push(overlayStore.get().open));
  t.after(() => {
    unsubscribe();
    overlayStore.set(prev);
  });

  const terminal = { tagName: "TEXTAREA", isConnected: true };
  const canFocus = (selection = false) =>
    shouldAutoFocusPaneTarget({
      target: terminal,
      targetPane: null,
      activeElement: null,
      overlayCount: overlayStore.get().open,
      hasNonCollapsedSelection: selection,
      pointerButtonsDown: 0,
    });
  assert.equal(prev.open, 0);
  assert(canFocus());
  ui.overlayStore.set({ open: 1 });
  assert(!canFocus());
  overlayStore.set({ open: 2 });
  assert.equal(ui.overlayStore.get().open, 2);
  ui.overlayStore.set({ open: 1 });
  assert(!canFocus());
  ui.overlayStore.set({ open: 0 });
  assert(!canFocus(true));
  assert(canFocus());
  assert.deepEqual(events, [1, 2, 1, 0]);
});
