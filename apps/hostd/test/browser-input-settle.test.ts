import { test } from "node:test";
import assert from "node:assert/strict";
import { settleBrowserInput } from "../src/portal/settleBrowserInput.ts";

test("input completion follows the page signal, releases listeners and preserves popup delivery", async () => {
  const listeners = new Set<(method: string, params?: any) => void>();
  const emit = (method: string, params = {}) => listeners.forEach((fn) => fn(method, params));
  const seen: string[] = [];
  const session = {
    onCdpEvent(fn: (method: string, params: any) => void) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    async refreshNavState() {
      seen.push("history");
    },
    async waitForLoadSignal() {
      seen.push("load");
    },
  };
  const run = (dispatch: () => void) =>
    settleBrowserInput(
      session,
      async () => dispatch(),
      async () => {
        seen.push("popup");
      },
    );
  for (let i = 0; i < 10000; i++) await run(() => {});
  assert.equal(seen.length, 10000);
  assert.equal(seen.filter((item) => item === "history").length, 10000);
  assert.equal(listeners.size, 0);
  seen.length = 0;
  await run(() => emit("Page.windowOpen"));
  assert.ok(seen.includes("popup"));
  await run(() => emit("Page.frameRequestedNavigation"));
  assert.ok(seen.includes("load"));
  seen.length = 0;
  await run(() => {
    emit("Page.frameStartedLoading", { frameId: "page" });
    emit("Page.frameStoppedLoading", { frameId: "page" });
  });
  assert.deepEqual(seen, ["history"]);
  await assert.rejects(
    run(() => {
      throw Error("closed");
    }),
    /closed/,
  );
  assert.equal(listeners.size, 0);
});
