import assert from "node:assert/strict";
import test from "node:test";
import * as wire from "../src/index.ts";

test("a capability requires affirmative evidence from a live host hello", () => {
  const both = { workspaceImport: true, guardedIdleClose: true };
  assert.deepEqual(wire.hostCapabilities({ ...both, extra: "not public" }), both);
  for (const value of [undefined, null, [], false, "true"]) assert.equal(wire.hostCapabilities(value), undefined);
  for (const value of [0, "yes", "false", 1, null, {}, [true], undefined]) {
    assert.deepEqual(wire.hostCapabilities({ guardedIdleClose: value, workspaceImport: value }),
      { guardedIdleClose: false, workspaceImport: false });
  }
});

test("operation references, preview results and paths must not become diagnostic log payloads", () => {
  for (const method of ["workspace.discoverImportable", "workspace.importSpaces",
    "workspace.undoImport", "terminal.closeIfIdle"] satisfies wire.RpcMethod[]) {
    assert.equal(wire.privateRpcPayload(method), true, method);
  }
});
