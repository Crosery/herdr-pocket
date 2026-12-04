import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { gzipSync } from "node:zlib";

import { latestRelease, setLink, tarVersion, update } from "../src/index.ts";

const TAR = process.platform === "win32" ? "tar.exe" : "tar";
const tempDirs: string[] = [];

function makeTemp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

after(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

function makeTarHeader(name: string, size: number): Buffer {
  const h = Buffer.alloc(512, 0);
  h.write(name, 0, 100, "utf8");
  h.write("0000644\0", 100, "ascii");
  h.write("0000000\0", 108, "ascii");
  h.write("0000000\0", 116, "ascii");
  h.write(`${size.toString(8).padStart(11, "0")}\0`, 124, "ascii");
  h.write("00000000000\0", 136, "ascii");
  h.write("        ", 148, "ascii");
  h.write("0", 156, "ascii");
  h.write("ustar\0", 257, "ascii");
  h.write("00", 263, "ascii");
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += h[i]!;
  h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
  return h;
}

function makeTarGzWithVersion(dir: string, name: string, version: string): string {
  const body = Buffer.from(JSON.stringify({ name: "herdr-pocket", version }), "utf8");
  const rem = body.length % 512;
  const padded = rem === 0 ? body : Buffer.concat([body, Buffer.alloc(512 - rem, 0)]);
  const tar = Buffer.concat([makeTarHeader("pkg/package.json", body.length), padded, Buffer.alloc(1024, 0)]);
  const out = join(dir, name);
  writeFileSync(out, gzipSync(tar));
  return out;
}

function writeFakeInstall(root: string, version: string): void {
  const relDir = join(root, "releases", version);
  mkdirSync(join(relDir, "apps", "hostd", "src"), { recursive: true });
  writeFileSync(join(relDir, "package.json"), JSON.stringify({ name: "herdr-pocket", version }));
  writeFileSync(join(relDir, "apps", "hostd", "src", "cli.ts"), `console.log(${JSON.stringify(version)});\n`);
  setLink(root, "current", `releases/${version}`);
}

describe("packages/update security: release version path traversal protection (EB-08)", () => {
  test("tarVersion rejects path separators, parent segments, null bytes, and non-semver strings", () => {
    const dir = makeTemp("hp-upd-sec-tarver-");
    const badVersions = [
      "../../victim",
      "../escape",
      "..",
      ".",
      "1.0.0/../../victim",
      "1.0.0\\..\\victim",
      "1.0.0\0evil",
      "/etc/passwd",
      "1.0.0-alpha..beta",
      "C:\\Windows\\System32",
    ];
    for (let i = 0; i < badVersions.length; i++) {
      const v = badVersions[i]!;
      const gz = makeTarGzWithVersion(dir, `bad-${i}.tar.gz`, v);
      assert.throws(() => tarVersion(gz), /invalid|unsafe/i, `tarVersion must reject version=${JSON.stringify(v)}`);
    }

    const okVersions = ["1.2.3", "0.2.35-rc.1", "2.0.0+build.42", "1.0.0-beta.1+exp.sha.5114f85"];
    for (let i = 0; i < okVersions.length; i++) {
      const v = okVersions[i]!;
      const gz = makeTarGzWithVersion(dir, `ok-${i}.tar.gz`, v);
      assert.equal(tarVersion(gz), v);
    }
  });

  test("update(--from) rejects malicious package.json versions before touching filesystem outside releases/", async () => {
    const base = makeTemp("hp-upd-sec-from-");
    const victim = join(base, "victim");
    mkdirSync(victim, { recursive: true });
    writeFileSync(join(victim, "sentinel.txt"), "must-survive");

    const root = join(base, "install");
    writeFakeInstall(root, "1.0.0");

    for (const malicious of ["../../victim", "../victim", "1.0.0/../../victim", "1.0.0\\..\\..\\victim"]) {
      const stage = makeTemp("hp-upd-sec-stage-");
      mkdirSync(join(stage, "pkg", "apps", "hostd", "src"), { recursive: true });
      writeFileSync(join(stage, "pkg", "package.json"), JSON.stringify({ name: "herdr-pocket", version: malicious }));
      writeFileSync(join(stage, "pkg", "apps", "hostd", "src", "cli.ts"), `console.log(${JSON.stringify(malicious)});\n`);
      const bundle = join(stage, "bundle.tar.gz");
      execFileSync(TAR, ["-czf", bundle, "-C", stage, "pkg"]);

      await assert.rejects(
        () => update({ service: "host", from: bundle, restart: false, layout: { root }, log: () => {} }),
        /invalid|unsafe/i,
        `update() must reject malicious version ${JSON.stringify(malicious)}`,
      );
      assert.equal(existsSync(join(victim, "sentinel.txt")), true, `victim must survive ${JSON.stringify(malicious)}`);
    }
  });

  test("latestRelease rejects malicious API tag_name traversal and allows valid SemVer tags", async () => {
    let tagName = "v../../victim";
    const srv = createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ tag_name: tagName, assets: [] }));
    });
    const port = await new Promise<number>((r) => srv.listen(0, "127.0.0.1", () => r((srv.address() as AddressInfo).port)));
    const prevApi = process.env.HERDR_POCKET_API;
    process.env.HERDR_POCKET_API = `http://127.0.0.1:${port}`;
    try {
      for (const badTag of ["v../../victim", "../escape", "v1.0.0/../../x", "v1.0.0\\..\\x", "v1.0.0\0x"]) {
        tagName = badTag;
        await assert.rejects(
          () => latestRelease(),
          /invalid|unsafe/i,
          `latestRelease() must reject tag_name=${JSON.stringify(badTag)}`,
        );
      }

      tagName = "v2.4.6-rc.1";
      const ok = await latestRelease();
      assert.equal(ok.version, "2.4.6-rc.1");
    } finally {
      if (prevApi === undefined) delete process.env.HERDR_POCKET_API;
      else process.env.HERDR_POCKET_API = prevApi;
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  test("valid SemVer reinstall with build metadata still succeeds inside releases/", async () => {
    const base = makeTemp("hp-upd-sec-valid-");
    const root = join(base, "install");
    writeFakeInstall(root, "1.0.0+abc");

    const stage = makeTemp("hp-upd-sec-valid-stage-");
    mkdirSync(join(stage, "pkg", "apps", "hostd", "src"), { recursive: true });
    writeFileSync(join(stage, "pkg", "package.json"), JSON.stringify({ name: "herdr-pocket", version: "1.0.0+abc" }));
    writeFileSync(join(stage, "pkg", "apps", "hostd", "src", "cli.ts"), 'console.log("1.0.0+abc");\n');
    const bundle = join(stage, "bundle.tar.gz");
    execFileSync(TAR, ["-czf", bundle, "-C", stage, "pkg"]);

    const res = await update({ service: "host", from: bundle, restart: false, layout: { root }, log: () => {} });
    assert.equal(res.changed, true);
    assert.equal(res.to, "1.0.0+abc");
  });
});
