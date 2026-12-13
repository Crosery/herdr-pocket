import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { ToolUpdateManager, type ToolUpdateDeps } from "../src/toolUpdate.ts";
const unix = process.platform !== "win32";
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const original = (id: string, version: string) =>
  `#!/bin/sh\nif [ "$1" = "--version" ]; then echo '${id} ${version}'; exit 0; fi\nif [ "$1" = "hold" ]; then echo 'running'; read response; echo 'survived'; exit 0; fi\nexit 7\n`;
const old = "1.0.0",
  version = "1.1.0";
function fixture(
  t: TestContext,
  id: "hc" | "uniflo",
  opt: {
    mac?: boolean;
    version?: string;
    badDigest?: boolean;
    generation?: number;
    method?: string;
    arch?: string;
    stop?: boolean;
    retry?: boolean;
    intervene?: (bin: string) => void;
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "stage-safe-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const home = join(root, "home");
  const binDir = join(home, ".local/bin");
  const binary = join(binDir, id === "hc" ? "herdr-core" : "uniflo");
  mkdirSync(binDir, { recursive: true });
  const config = join(root, "conf");
  mkdirSync(config);
  const target = "x86_64-unknown-linux-musl";
  const record = join(config, "install.json");
  const macApp = join(home, ".local/share/herdr-core/active/Herdr Core.app");
  const rel = "Contents/MacOS/herdr-core";
  const actual = opt.mac ? join(macApp, rel) : binary;
  mkdirSync(dirname(actual), { recursive: true });
  writeFileSync(actual, original(id, old), { mode: 0o755 });
  if (opt.mac) {
    symlinkSync(macApp, join(home, ".local/share/herdr-core/current"));
    symlinkSync(join(home, ".local/share/herdr-core/current", rel), binary);
  }
  if (id === "hc") symlinkSync("herdr-core", join(binDir, "hc"));
  else writeFileSync(record, JSON.stringify({ method: opt.method ?? "binary", target, path: binary, version: old }));
  const archivePath =
    id === "hc" ? (opt.mac ? `Herdr Core.app/${rel}` : "herdr-core") : `uniflo-${version}-${target}/uniflo`;
  const asset = id === "hc" ? "herdr-core.tar.gz" : `uniflo-${version}-${target}.tar.gz`;
  const tree = join(root, "release");
  mkdirSync(dirname(join(tree, archivePath)), { recursive: true });
  writeFileSync(join(tree, archivePath), original(id, opt.version ?? version), { mode: 0o755 });
  const bytes = execFileSync("tar", ["-czf", "-", "-C", tree, "."]);
  const digest = opt.badDigest ? "0".repeat(64) : sha256(bytes);
  const calls: string[] = [];
  let downloads = 0,
    enabled = true;
  const deps: ToolUpdateDeps = {
    home,
    env: {
      HC_INSTALL_DIR: binDir,
      UNIFLO_CONFIG_DIR: config,
      HERDR_RELEASES_URL: "https://pocket.example.com",
      UNIFLO_RELEASE_BASE_URL: "https://pocket.example.com/releases",
    },
    platform: opt.mac ? "darwin" : "linux",
    arch: opt.arch ?? "x64",
    getToolBin: () => binary,
    setToolBin() {},
    hcBin: () => join(binDir, "hc"),
    getTools: () => ({ [id]: old, latest: { [id]: version } }),
    setToolVersion() {
      throw new Error("must not overwrite running version");
    },
    setLatestVersion() {},
    refreshUpstream: async () => {},
    automaticEnabled: () => enabled,
    hc: { version: old, hello: async () => ({ version: old, generation: 1 }), available: async () => true },
    runCmd: async (cmd, args) => {
      calls.push([cmd.split("/").pop(), ...args.slice(0, 2)].join(" "));
      if (args[0] === "--version")
        return { code: 0, stdout: execFileSync(cmd, args, { encoding: "utf8" }), stderr: "" };
      if (args.join(" ") === "update --check --json")
        return {
          code: 10,
          stdout: JSON.stringify({ current: old, latest: version, method: opt.method ?? "binary" }),
          stderr: "",
        };
      if (cmd === "/usr/bin/codesign")
        return { code: 0, stdout: "", stderr: 'designated => identifier "dev.herdr.core" and anchor apple generic' };
      if (opt.mac && args[0] === "--hc-install-bundle") {
        assert.equal(args[1], cmd);
        assert.equal(args[2], binary);
        renameSync(cmd, actual);
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 2, stdout: "", stderr: "unexpected command" };
    },
    fetchText: async (url) =>
      url.endsWith("SHA256SUMS")
        ? `${digest}  ${asset}\n`
        : JSON.stringify({
            version,
            generation: opt.generation ?? 1,
            targets: {
              [opt.mac ? "macos-x86_64" : "linux-x86_64"]: {
                url: `https://pocket.example.com/${asset}`,
                sha256: digest,
              },
            },
          }),
    download: async (opts) => {
      downloads++;
      assert.equal(opts.requireChecksum, true);
      assert.equal(opts.expectedSha256, digest);
      assert.ok(opts.mirrors[0]?.endsWith(asset));
      writeFileSync(opts.destPath, bytes);
      if (opt.stop) enabled = false;
      opt.intervene?.(actual);
      return {
        path: opts.destPath,
        mirror: opts.mirrors[0]!,
        sha256: digest,
        size: bytes.length,
        chunks: 1,
        chunkSizeBytes: bytes.length,
        usedRange: false,
      };
    },
  };
  const manager = new ToolUpdateManager(deps);
  const execute = () => manager.startOrJoinUpdate({ targets: [id], mode: "automatic" });
  return { execute, downloads: () => downloads, bin: actual, manager, record, calls, binDir };
}
for (const id of ["hc", "uniflo"] as const) {
  test(
    `${id} is installed atomically for next launch while a real old process continues`,
    { skip: !unix },
    async (t) => {
      const f = fixture(t, id);
      const child = spawn(f.bin, ["hold"]);
      t.after(() => child.kill());
      await once(child.stdout, "data");
      const before = statSync(f.bin).ino;
      const jobs = await Promise.all(Array.from({ length: 128 }, () => f.execute()));
      const alive = once(child.stdout, "data");
      child.stdin.end("finish\n");
      assert.match(String((await alive)[0]), /survived/);
      assert.equal(jobs[0]?.completed[0]?.status, "staged", jobs[0]?.completed[0]?.message);
      assert.ok(jobs.every((j) => j.jobId === jobs[0]?.jobId));
      assert.equal(f.downloads(), 1);
      assert.notEqual(statSync(f.bin).ino, before);
      assert.equal(execFileSync(f.bin, ["--version"], { encoding: "utf8" }).trim(), `${id} ${version}`);
      assert.equal(f.manager.guardState().staged[id], version);
      assert.ok(!f.calls.some((c) => / restart| setup|update --json/.test(c)));
      if (id === "uniflo") assert.equal(JSON.parse(readFileSync(f.record, "utf8")).version, version);
      await f.execute();
      assert.equal(f.downloads(), 1);
    },
  );
  for (const reason of ["badDigest", "version", "stop", "replacement"] as const) {
    test(`${id} keeps the existing file when staging is interrupted by ${reason}`, { skip: !unix }, async (t) => {
      const replacement = original(id, "1.2.0");
      const f = fixture(t, id, {
        badDigest: reason === "badDigest",
        version: reason === "version" ? "1.9.9" : version,
        stop: reason === "stop",
        intervene:
          reason === "replacement"
            ? (bin) => {
                writeFileSync(bin + ".new", replacement, { mode: 0o755 });
                renameSync(bin + ".new", bin);
              }
            : undefined,
      });
      const r = await f.execute();
      assert.equal(r.completed[0]?.ok, false);
      assert.equal(f.downloads(), 1);
      assert.equal(readFileSync(f.bin, "utf8"), reason === "replacement" ? replacement : original(id, old));
      assert.deepEqual(f.manager.guardState().staged, {});
      assert.equal(readdirSync(f.binDir).filter((x) => x.startsWith(".pocket-")).length, 0);
    });
  }
}
test(
  "different generations, other architectures and package-manager owned installs never download",
  { skip: !unix },
  async (t) => {
    for (const f of [
      fixture(t, "hc", { generation: 2 }),
      fixture(t, "hc", { arch: "arm64" }),
      fixture(t, "uniflo", { method: "cargo" }),
    ]) {
      const job = await f.execute();
      assert.equal(job.completed[0]?.status, "failed");
      assert.equal(f.downloads(), 0);
      assert.ok(!f.calls.some((c) => / update$|update --json/.test(c)));
    }
  },
);
test("a bundled macOS core uses only the verified full bundle install operation", { skip: !unix }, async (t) => {
  const f = fixture(t, "hc", { mac: true });
  const r = await f.execute();
  assert.equal(r.completed[0]?.status, "staged", r.completed[0]?.message);
  assert.ok(f.calls.some((c) => c.includes("--hc-install-bundle")));
  assert.ok(f.calls.some((c) => c.includes("codesign --verify")));
  assert.equal(
    f.calls.some((c) => c.includes("restart")),
    false,
  );
});

test(
  "a repeat Uniflo update preserves the staged disk version until the daemon acknowledges it",
  { skip: !unix },
  async (t) => {
    const f = fixture(t, "uniflo");
    assert.equal((await f.execute()).completed[0]?.status, "staged");
    const repeated = await f.execute();
    assert.equal(repeated.completed[0]?.status, "staged");
    assert.equal(repeated.completed[0]?.fromVersion, old);
    assert.equal(repeated.tools.guard?.staged.uniflo, version);
    assert.equal(f.downloads(), 1);
    f.manager.observeRuntime("uniflo", old, version);
    assert.equal(f.manager.guardState().staged.uniflo, version);
    f.manager.observeRuntime("uniflo", version, version);
    assert.equal(f.manager.guardState().staged.uniflo, undefined);
  },
);
