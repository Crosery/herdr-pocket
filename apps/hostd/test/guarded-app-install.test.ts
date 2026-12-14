import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { ToolUpdateManager } from "../src/toolUpdate.ts";

for (const scenario of [
  "success",
  "late-open",
  "disabled",
  "superseded",
  "wrong-arch",
  "wrong-version",
  "read-failed",
  "missing-digest",
  "different-hash",
  "probe-timeout",
] as const) {
  test(`guarded desktop install: ${scenario}`, { skip: process.platform === "win32" }, async (t) => {
    const root = mkdtempSync(join(tmpdir(), "desktop-guard-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const target = join(root, "install/herdr-app"),
      tree = join(root, "package");
    mkdirSync(dirname(target));
    mkdirSync(tree);
    const binary = (version: string) => `#!/bin/sh\necho 'herdr-app ${version}'\n`;
    const current = "1.0.0",
      next = "1.1.0",
      external = "1.2.0";
    writeFileSync(target, binary(current), { mode: 0o755 });
    const old = statSync(target);
    writeFileSync(join(tree, "herdr-app"), binary(scenario === "wrong-version" ? external : next), { mode: 0o755 });
    const bytes = execFileSync("tar", ["-czf", "-", "-C", tree, "herdr-app"]);
    const sha = createHash("sha256").update(bytes).digest("hex");
    const manifest = {
      version: next,
      targets: {
        [scenario === "wrong-arch" ? "linux-aarch64" : "linux-x86_64"]: {
          url: "https://pocket.example.com/herdr-app.tar.gz",
          sha256: scenario === "missing-digest" ? "" : scenario === "different-hash" ? "0".repeat(64) : sha,
        },
      },
    };
    let active = false,
      enabled = true,
      downloads = 0,
      observed: string | undefined;
    const manager = new ToolUpdateManager({
      platform: "linux",
      arch: "x64",
      home: root,
      env: { HERDR_RELEASES_URL: "https://pocket.example.com" },
      getTools: () => ({ app: current, latest: { app: next } }),
      getToolBin: () => undefined,
      setToolBin() {},
      setToolVersion: (_, v) => {
        observed = v;
      },
      setLatestVersion() {},
      refreshUpstream: async () => {},
      herdrAppPlaces: () => [target],
      herdrAppVersion: async (places) => {
        const file = places?.[0];
        if (!file || !existsSync(file)) return undefined;
        if (file === target && statSync(file).ino !== old.ino && scenario === "read-failed") return undefined;
        return /herdr-app ([.\d]+)/.exec(readFileSync(file, "utf8"))?.[1];
      },
      app: {
        ls: async () => {
          throw new Error("guard owns the live check");
        },
        command: async () => assert.fail("must not restart the app"),
      },
      busy: () => {
        if (scenario === "probe-timeout") throw new Error("probe failed");
        return active;
      },
      automaticEnabled: () => enabled,
      fetchText: async () => JSON.stringify(manifest),
      fetchBytes: async () => {
        throw new Error("unguarded download");
      },
      download: async (o) => {
        downloads++;
        assert.equal(o.requireChecksum, true);
        assert.ok(o.destPath.startsWith(dirname(target)));
        if (scenario === "late-open") active = true;
        if (scenario === "disabled") enabled = false;
        if (scenario === "superseded") {
          writeFileSync(target + ".external", binary(external));
          renameSync(target + ".external", target);
        }
        writeFileSync(o.destPath, bytes);
        return {
          path: o.destPath,
          size: bytes.length,
          sha256: sha,
          mirror: o.mirrors[0]!,
          chunks: 1,
          chunkSizeBytes: bytes.length,
          usedRange: false,
        };
      },
    });
    const job = await manager.startOrJoinUpdate({ mode: "automatic", targets: ["app"] });
    const result = job.completed[0]!;
    assert.equal(
      result.status,
      scenario === "success" ? "updated" : scenario === "late-open" ? "deferred" : "failed",
      result.message,
    );
    assert.equal(downloads, ["wrong-arch", "missing-digest", "probe-timeout"].includes(scenario) ? 0 : 1);
    assert.equal(
      readFileSync(target, "utf8"),
      binary(scenario === "success" ? next : scenario === "superseded" ? external : current),
    );
    assert.equal(observed, scenario === "success" ? next : undefined);
    assert.deepEqual(readdirSync(dirname(target)), ["herdr-app"]);
  });
}
