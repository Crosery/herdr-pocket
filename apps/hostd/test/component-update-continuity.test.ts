import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { ToolUpdateManager, type ToolUpdateDeps } from "../src/toolUpdate.ts";
import { herdrAppVersion } from "../src/upstream.ts";

const old = "1.0.0", next = "1.1.0";
const unix = { skip: process.platform === "win32" };
const ok = { code: 0, stdout: "", stderr: "" };
const signature = { ...ok, stderr: 'designated => identifier "dev.herdr.core" and anchor apple generic' };
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "component-upgrade-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const deps: ToolUpdateDeps = {
    platform: "darwin", arch: "arm64", home: root, env: { HERDR_RELEASES_URL: "https://pocket.example.com" },
    automaticEnabled: () => true, refreshUpstream: async () => {}, getTools: () => ({ hc: old, app: next, latest: { hc: next, app: next } }),
    setToolVersion() {}, setLatestVersion() {}, getToolBin: () => undefined, setToolBin() {},
    hc: { hello: async () => ({ version: old, generation: 1 }), available: async () => true },
    runCmd: async (cmd) => cmd === "/usr/bin/codesign" ? signature : ok,
  };
  let downloads = 0;
  function archive(path: string, data: string) {
    const tree = join(root, "release"), file = join(tree, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, data, { mode: 0o755 });
    const bytes = execFileSync("tar", ["-czf", "-", "-C", tree, "."]);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    deps.fetchText = async () => JSON.stringify({ version: next, generation: 1,
      targets: { "macos-aarch64": { url: "https://pocket.example.com/component.tar.gz", sha256 } } });
    deps.fetchBytes = async () => { downloads++; return bytes; };
    deps.download = async (o) => {
      downloads++;
      writeFileSync(o.destPath, bytes);
      return { path: o.destPath, mirror: o.mirrors[0]!, sha256, size: bytes.length, chunks: 1, chunkSizeBytes: bytes.length, usedRange: false };
    };
  }
  return { root, deps, archive, downloads: () => downloads };
}

for (const mode of ["automatic", "fleet"] as const) {
  test(`${mode} keeps component errors visible and runs the independently guarded host upgrade once`, async (t) => {
    const { deps } = fixture(t);
    let launches = 0, stages = 0;
    deps.stage = async () => { stages++; throw new Error("component unavailable"); };
    deps.updateHostd = async () => {
      launches++;
      return { id: "hostd", ok: true, status: "restarting", message: "ready" };
    };
    const manager = new ToolUpdateManager(deps);
    const jobs = await Promise.all(Array.from({ length: 512 }, () => manager.startOrJoinUpdate({ targets: ["hostd", "hc", "uniflo"], mode })));
    assert.equal(new Set(jobs.map((j) => j.jobId)).size, 1);
    assert.deepEqual(jobs[0]!.completed.map((c) => c.status), ["failed", "failed", "restarting"]);
    assert.equal(launches, 1);
    assert.equal(stages, 2);
    deps.busy = () => true;
    assert.equal((await manager.startOrJoinUpdate({ targets: ["hc", "hostd"], mode })).completed[1]?.status, "deferred");
    assert.equal(launches, 1);
  });
}

test("explicit core update verifies disk even if the serving process has not changed", async (t) => {
  const { deps } = fixture(t);
  let disk = next;
  const commands: string[] = [];
  deps.hcBin = () => "fixture";
  deps.runCmd = async (_, args) => {
    commands.push(args[0]!);
    return { ...ok, stderr: args[0] === "--version" ? `herdr-core v${disk}` : "" };
  };
  const m = new ToolUpdateManager(deps);
  const job = await m.startOrJoinUpdate({ targets: ["hc"] });
  assert.equal(job.completed[0]?.status, "staged");
  assert.equal(job.tools.guard?.staged.hc, next);
  assert.equal(job.tools.hc, old);
  assert.deepEqual(commands, ["update", "--version"]);
  disk = old;
  assert.equal((await m.updateOne("hc")).status, "failed");
});

for (const outcome of ["switch", "unchanged", "diverted", "wrong-version", "install-error", "racing-installer"] as const) {
  test(`core bundle checks the installed entry after the current symlink changes: ${outcome}`, unix, async (t) => {
    const { root, deps, archive } = fixture(t);
    const rel = "Contents/MacOS/herdr-core", current = join(root, ".local/share/herdr-core/current");
    const entry = join(root, ".local/bin/herdr-core"), prior = join(dirname(current), "previous", rel);
    const file = (version: string) => `#!/bin/sh\necho 'hc ${version}'\n`;
    mkdirSync(dirname(prior), { recursive: true });
    mkdirSync(dirname(entry), { recursive: true });
    writeFileSync(prior, file(old), { mode: 0o755 });
    symlinkSync(join(dirname(current), "previous"), current);
    symlinkSync(join(current, rel), entry);
    archive(join("Herdr Core.app", rel), file(next));
    const download = deps.download!;
    deps.download = async (opts) => {
      const fetched = await download(opts);
      if (outcome === "racing-installer") {
        const newer = join(dirname(current), "external");
        mkdirSync(dirname(join(newer, rel)), { recursive: true });
        writeFileSync(join(newer, rel), file("2.0.0"), { mode: 0o755 });
        symlinkSync(newer, current + ".external");
        renameSync(current + ".external", current);
      }
      return fetched;
    };
    deps.hcBin = () => prior;
    deps.setToolVersion = () => assert.fail("serving process must survive staging");
    let installed = false, reads = 0;
    deps.runCmd = async (bin, args) => {
      if (bin === "/usr/bin/codesign") return signature;
      if (args[0] === "--version") {
        if (installed && realpathSync(bin) === realpathSync(entry)) reads++;
        return { ...ok, stdout: execFileSync(bin, args, { encoding: "utf8" }) };
      }
      assert.deepEqual(args, ["--hc-install-bundle", bin, entry]);
      if (outcome === "install-error") return { ...ok, code: 1 };
      const release = join(dirname(current), "new");
      mkdirSync(dirname(join(release, rel)), { recursive: true });
      writeFileSync(join(release, rel), file(outcome === "wrong-version" ? old : next), { mode: 0o755 });
      if (outcome !== "unchanged") {
        symlinkSync(release, current + ".next");
        renameSync(current + ".next", current);
      }
      if (outcome === "diverted") {
        symlinkSync(prior, entry + ".next");
        renameSync(entry + ".next", entry);
      }
      installed = true;
      return ok;
    };
    const r = (await new ToolUpdateManager(deps).startOrJoinUpdate({ mode: "automatic", targets: ["hc"] })).completed[0]!;
    assert.equal(r.status, outcome === "switch" ? "staged" : "failed", r.message);
    if (outcome === "switch") assert.equal(reads, 1);
    if (outcome === "racing-installer") {
      assert.equal(installed, false);
      assert.equal(readFileSync(entry, "utf8"), file("2.0.0"));
    }
    assert.equal(readFileSync(prior, "utf8"), file(old));
  });
}

const plist = (v: string) => `<plist><key>CFBundleShortVersionString</key><string>${v}</string></plist>`;
function copies(t: TestContext) {
  const f = fixture(t);
  const rel = "Herdr.app/Contents/Info.plist";
  const places = ["system", "user"].map((dir) => join(f.root, dir, rel));
  for (const [i, p] of places.entries()) {
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, plist(i === 0 ? next : old));
  }
  f.deps.herdrAppPlaces = () => places;
  return { ...f, places, rel };
}
test("both installed bundles contribute to the advertised version regardless of search order", async (t) => {
  const { places } = copies(t);
  assert.equal(await herdrAppVersion(places), old);
  assert.equal(await herdrAppVersion([...places].reverse()), old);
});
for (const mode of [undefined, "fleet", "automatic"] as const) {
  for (const fault of ["none", "readback", "newer", "replaced"] as const) {
    test(`${mode ?? "explicit"} validates both application copies before retiring backups: ${fault}`, unix, async (t) => {
      const { deps, places, archive, downloads, rel } = copies(t);
      const [first, second] = places as [string, string];
      const firstVersion = fault === "newer" ? "2.0.0" : fault === "none" ? next : "0.9.0";
      writeFileSync(first, plist(firstVersion));
      archive(rel, plist(next));
      deps.app = { ls: async () => ({}), command: async () => assert.fail("one running copy cannot acknowledge both") };
      let reported: string | undefined;
      deps.setToolVersion = (_, v) => { reported = v; };
      deps.herdrAppVersion = async (paths) => {
        const v = await herdrAppVersion(paths);
        if (paths?.length === 1 && paths[0] === second && v === next && fault === "readback") return undefined;
        return v;
      };
      const fetchText = deps.fetchText!;
      deps.fetchText = async (...args) => {
        if (fault === "replaced") writeFileSync(second, plist("3.0.0"));
        return fetchText(...args);
      };
      const result = (await new ToolUpdateManager(deps).startOrJoinUpdate({ mode, targets: ["app"], waitMs: 10000 })).completed[0]!;
      assert.equal(result.status, fault === "none" ? "updated" : "failed", result.message);
      if (fault === "none") assert.equal(downloads(), 1);
      assert.equal(reported, fault === "none" ? next : undefined);
      assert.equal(readFileSync(first, "utf8"), plist(fault === "none" ? next : firstVersion));
      assert.equal(readFileSync(second, "utf8"), plist(fault === "none" ? next : fault === "replaced" ? "3.0.0" : old));
      for (const p of places) assert.deepEqual(readdirSync(dirname(dirname(dirname(p)))), ["Herdr.app"]);
      assert.ok(existsSync(first));
    });
  }
}

for (const mode of ["automatic", "fleet"] as const) {
  test(`${mode} preserves an uncertain desktop result without losing the requested host upgrade`, async (t) => {
    const { deps } = fixture(t);
    let restarts = 0, attempted = 0, busy = false;
    deps.busy = () => busy;
    deps.updateHostd = async () => {
      restarts++;
      return { id: "hostd", ok: true, status: "restarting", message: "ready" };
    };
    deps.herdrAppPlaces = () => { attempted++; throw Error("unverified installation"); };
    const manager = new ToolUpdateManager(deps);
    const first = await manager.startOrJoinUpdate({ mode, targets: ["app", "hostd"] });
    assert.equal(first.completed[0]?.status, "failed");
    if (mode === "fleet") {
      assert.deepEqual(manager.guardState().deferred, ["hostd"]);
      assert.equal(restarts, 0);
      busy = true;
      await manager.retryDeferred();
      assert.equal(restarts, 0);
      busy = false;
      await Promise.all(Array.from({ length: 512 }, () => manager.retryDeferred()));
    }
    assert.equal(restarts, 1);
    assert.equal(attempted, 1);
    assert.deepEqual(manager.guardState().deferred, []);
  });
}

for (const scenario of ["both-old", "appeared-late", "policy-change", "late-busy", "signature-mismatch"] as const) {
  test(`staged desktop bundle group commits only after every target is ready: ${scenario}`, unix, async (t) => {
    const { deps, places, archive, downloads, rel } = copies(t);
    const [first, second] = places as [string, string];
    writeFileSync(first, plist(old));
    if (scenario === "appeared-late") rmSync(dirname(dirname(second)), { recursive: true, force: true });
    archive(rel, plist(next));
    let verified = 0, allowed = true;
    deps.automaticEnabled = () => allowed;
    deps.busy = () => scenario === "late-busy" && verified > 0;
    deps.runCmd = async (cmd, args) => {
      assert.equal(cmd, "/usr/bin/codesign");
      if (args[0] === "--verify") {
        verified++;
        if (scenario === "signature-mismatch" && verified === 2) return { ...ok, code: 1 };
      }
      return signature;
    };
    deps.herdrAppVersion = async (paths) => {
      const v = await herdrAppVersion(paths);
      if (v === next && paths?.[0] === first) {
        if (scenario === "policy-change") allowed = false;
        if (scenario === "appeared-late") {
          mkdirSync(dirname(second), { recursive: true });
          writeFileSync(second, plist(old));
        }
      }
      return v;
    };
    const snap = await new ToolUpdateManager(deps).startOrJoinUpdate({ targets: ["app"], mode: "automatic" });
    const result = snap.completed[0]!;
    assert.equal(result.status, scenario === "both-old" ? "updated" : scenario === "late-busy" ? "deferred" : "failed", result.message);
    assert.equal(downloads(), 1);
    assert.equal(verified, scenario === "appeared-late" ? 1 : 2);
    for (const file of places) assert.equal(readFileSync(file, "utf8"), plist(scenario === "both-old" ? next : old));
  });
}
