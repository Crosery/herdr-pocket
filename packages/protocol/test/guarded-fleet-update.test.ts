import { test } from "node:test";
import assert from "node:assert/strict";
import {
  configKeySpec,
  defaultClientConfig,
  parseClientConfig,
  withConfigValue,
  type RpcMethods,
  type ToolUpdateItemResult,
} from "../src/index.ts";

test("automatic installation is opt-in and a malformed value cannot enable it", () => {
  assert.equal(defaultClientConfig().update.autoInstall, false);
  assert.equal(configKeySpec("update.autoInstall")?.type, "boolean");
  for (const value of ["1", 1, "true", [], {}, null]) {
    const result = parseClientConfig({ update: { autoInstall: value } });
    assert.equal(result.config.update.autoInstall, false);
    assert.ok(result.problems.some((p) => p.level === "error" && p.key === "update.autoInstall"));
  }
  const result = parseClientConfig(withConfigValue({}, "update.autoInstall", true));
  assert.equal(result.config.update.autoInstall, true);
  assert.deepEqual(result.problems, []);
});

test("guarded and manual requests stay distinct and a staged version does not impersonate a running version", () => {
  const requests: RpcMethods["tools.update"]["params"][] = [
    { targets: ["hc"] },
    { targets: ["hc"], mode: "fleet" },
    { targets: ["hostd"], mode: "automatic" },
  ];
  const result: ToolUpdateItemResult = {
    id: "hc",
    ok: true,
    status: "staged",
    fromVersion: "1.0.0",
    toVersion: "1.0.1",
    message: "ready",
  };
  const snapshot: RpcMethods["tools.check"]["result"] = {
    hostVersion: "1.0.0",
    tools: {
      hc: result.fromVersion,
      guard: { autoInstall: false, staged: { hc: result.toVersion }, deferred: ["app"] },
    },
  };
  assert.deepEqual(
    requests.map((r) => r.mode),
    [undefined, "fleet", "automatic"],
  );
  assert.notEqual(snapshot.tools.hc, snapshot.tools.guard?.staged.hc);
});
