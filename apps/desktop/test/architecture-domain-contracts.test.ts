import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";
import { ASSISTANT_CONNECTOR_KINDS, SOCIAL_QR_PLATFORMS } from "@herdr-pocket/protocol";
import { SOCIAL_PHONE_CHANNELS, isAssistantPhoneChannel } from "../src/lib/assistantPhoneTypes.ts";

test("phone account picker, runtime guard and protocol agree on all supported channels", () => {
  const channels = SOCIAL_PHONE_CHANNELS.map(c => c.id);
  assert.equal(channels.length, SOCIAL_QR_PLATFORMS.length);
  assert.deepEqual(new Set(channels), new Set(SOCIAL_QR_PLATFORMS));
  for (const kind of ASSISTANT_CONNECTOR_KINDS) {
    assert.equal(isAssistantPhoneChannel(kind), SOCIAL_QR_PLATFORMS.some(k => k === kind));
  }
  for (const channel of SOCIAL_PHONE_CHANNELS) assert.equal(channel.brand, channel.id);
});

test("domain contracts and producers do not import the rendering layer, even through type-only imports", () => {
  for (const name of ["assistantPhoneTypes", "selectOption", "alertSound", "browserMarkupExport", "browserMarkup", "browserHistoryStore", "useBrowserParityController"]) {
    const source = readFileSync(new URL("../src/lib/" + name + ".ts", import.meta.url), "utf8");
    const tree = ts.createSourceFile(name + ".ts", source, ts.ScriptTarget.Latest);
    assert.ok(tree.statements.length > 0);
    for (const statement of tree.statements) {
      if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) continue;
      const specifier = statement.moduleSpecifier;
      if (specifier && ts.isStringLiteral(specifier)) {
        assert.ok(!specifier.text.split("/").includes("components"), name + " -> " + specifier.text);
      }
    }
  }
});

test("history persists across visits, removal, undo, reload and clear without a mounted popover", async t => {
  const storage = new Map<string, string>();
  const store = await import("../src/lib/browserHistoryStore.ts");
  const oldWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: { localStorage: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  } } });
  t.after(() => {
    if (oldWindow) Object.defineProperty(globalThis, "window", oldWindow);
    else Reflect.deleteProperty(globalThis, "window");
  });
  const url = "https://pocket.example.com/history";
  store.recordSharedBrowserHistory({ url });
  store.recordSharedBrowserHistory({ url });
  assert.equal(store.sharedBrowserHistoryStore.get().entries[0]?.visitCount, 2);
  store.removeSharedBrowserHistory(url);
  assert.deepEqual(store.sharedBrowserHistoryStore.get().entries, []);
  store.undoRemoveSharedBrowserHistory();
  const reloaded = await import("../src/lib/browserHistoryStore.ts?reload");
  assert.equal(reloaded.sharedBrowserHistoryStore.get().entries[0]?.url, url);
  reloaded.clearSharedBrowserHistory("all");
  const cleared = await import("../src/lib/browserHistoryStore.ts?cleared");
  assert.deepEqual(cleared.sharedBrowserHistoryStore.get().entries, []);
});
