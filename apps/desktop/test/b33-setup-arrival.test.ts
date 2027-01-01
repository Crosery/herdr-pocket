import assert from "node:assert/strict";
import { test } from "node:test";
import { initialWorkspaceLesson, previousLesson } from "../src/lib/setupJourney";

test("首登只跳过已经完成的电脑接入；返回可以再加电脑", () => {
  const snapshot = {
    link: "online", hasSnapshot: true,
    devices: { viewer: {kind: "viewer", online: true}, desk: {kind: "host", online: true} },
  } as const;
  const first = initialWorkspaceLesson(snapshot);
  assert.equal(first, "workbench");
  assert.equal(previousLesson(first), "computer");
  for (const notReady of [
    { ...snapshot, hasSnapshot: false },
    { ...snapshot, link: "offline" },
    { ...snapshot, devices: { viewer: snapshot.devices.viewer } },
    { ...snapshot, devices: { desk: { ...snapshot.devices.desk, online: false } } },
  ] as const) assert.equal(initialWorkspaceLesson(notReady), "computer");
});
