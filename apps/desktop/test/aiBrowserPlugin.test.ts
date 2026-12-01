import assert from "node:assert/strict";
import { test } from "node:test";
import { aiBrowserPluginNeedsReinstall } from "../src/lib/aiBrowserPlugin.ts";

test("an AI browser plugin turned on without the engine this build needs is taken down for reinstall", () => {
  const ready = { installed: true, downloading: false, needsUpdate: false };
  // Turned on before the CEF engine existed: nothing downloaded.
  assert.equal(aiBrowserPluginNeedsReinstall(true, { ...ready, installed: false }), true);
  // Downloaded engine older than this build needs.
  assert.equal(aiBrowserPluginNeedsReinstall(true, { ...ready, needsUpdate: true }), true);
  // Current engine, plugin off, download in progress, or status unknown: leave it alone.
  assert.equal(aiBrowserPluginNeedsReinstall(true, ready), false);
  assert.equal(aiBrowserPluginNeedsReinstall(false, { ...ready, installed: false }), false);
  assert.equal(aiBrowserPluginNeedsReinstall(true, { ...ready, installed: false, downloading: true }), false);
  assert.equal(aiBrowserPluginNeedsReinstall(true, null), false);
});
