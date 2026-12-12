import test from "node:test";
import assert from "node:assert/strict";
import { noticeDestination } from "../src/lib/noticeDestination.ts";
test("a cold notice waits for the requested agent, reconnects in place and never opens another task", () => {
  assert.equal(noticeDestination(false, "idle", false), "waiting");
  assert.equal(noticeDestination(true, "offline", false), "waiting");
  assert.equal(noticeDestination(true, "online", false), "missing");
  assert.equal(noticeDestination(true, "online", true), "ready");
  assert.equal(noticeDestination(false, "idle", true), "waiting");
});
test("both notification implementations point to encoded agent routes and all choices remain readable", async () => {
  const fs = await import("node:fs" as string);
  const read = (name: string) => fs.readFileSync(new URL("../" + name, import.meta.url), "utf8");
  for (const path of ["android/src/main/java/dev/crosery/pocket/Notifier.kt", "ios/Notifier.swift"])
    assert.ok(
      read("modules/pocket-native/" + path).includes("agent/") &&
        read("modules/pocket-native/" + path).includes("notice=1"),
    );
  const ui = read("src/components/detail.tsx");
  assert.ok(ui.includes("entries.map(choiceRow)") && !ui.includes("entries.slice(0, compact"));
  assert.ok(!/numberOfLines=\{2\}[^>]*>\s*\{o\.(title|description)\}/.test(ui));
  assert.ok(!read("src/app/(tabs)/settings.tsx").includes("说明 agent 的提醒也能送到"));
});
test("welcome cannot accept or reject an old agent list before this connection has a snapshot", () => {
  for (const found of [true, false]) assert.equal(noticeDestination(true, "online", found, false), "waiting");
  assert.equal(noticeDestination(true, "online", true, true), "ready");
  assert.equal(noticeDestination(true, "online", false, true), "missing");
  assert.equal(noticeDestination(true, "unauthorized", false, false), "missing");
});
