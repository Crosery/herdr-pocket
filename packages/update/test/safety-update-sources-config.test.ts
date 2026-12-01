import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { DIRECT_SOURCE } from "@herdr-pocket/protocol";
import {
  ASSETS,
  appData,
  autoCheckEnabled,
  checkForUpdate,
  checkSummary,
  clientConfigPath,
  compareVersions,
  configDir,
  currentClientConfig,
  fileMentions,
  findLayout,
  latestRelease,
  linkTarget,
  localAppData,
  planUrls,
  raceSources,
  readClientConfig,
  readSourceCache,
  readVersion,
  rollback,
  setClientConfigValue,
  setLink,
  sourceCachePath,
  sourcePlan,
  sourcesFor,
  stateDir,
  sumFor,
  update,
  watchForUpdates,
  writeClientConfig,
  writeSourceCache,
} from "../src/index.ts";

function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 0x1_0000_0000;
  };
}

const TAR = process.platform === "win32" ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
const tempDirs: string[] = [];
const makeTemp = (prefix = "hp-safety-upd-") => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
};
after(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

function writeFakeRelease(dir: string, version: string, ok = true): void {
  mkdirSync(join(dir, "apps/hostd/src"), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "herdr-pocket", version }));
  writeFileSync(join(dir, "apps/hostd/src/cli.ts"), ok ? `console.log(${JSON.stringify(version)});\n` : `process.exit(2);\n`);
}

function makeFakeBundle(dir: string, version: string, innerVersion = version, ok = true): string {
  const stage = mkdtempSync(join(dir, "stage-"));
  writeFakeRelease(join(stage, `herdr-pocket-${version}`), innerVersion, ok);
  const out = join(dir, `bundle-${version}-${innerVersion}-${ok ? "ok" : "bad"}.tar.gz`);
  execFileSync(TAR, ["-czf", out, "-C", stage, `herdr-pocket-${version}`]);
  rmSync(stage, { recursive: true, force: true });
  return out;
}

function makeManagedRoot(dir: string, version: string): string {
  const root = join(dir, "install");
  writeFakeRelease(join(root, "releases", version), version);
  setLink(root, "current", `releases/${version}`);
  return root;
}

describe("safety: paths & cross-OS folder resolution", () => {
  test("configDir, stateDir, appData, and localAppData honor overrides and platform defaults", () => {
    assert.equal(configDir({ HERDR_POCKET_HOME: "/custom/cfg" }, false, "/srv/user"), "/custom/cfg");
    assert.equal(configDir({ HERDR_POCKET_HOME: "D:\\cfg" }, true, "C:\\Users\\example"), "D:\\cfg");
    assert.equal(configDir({}, false, "/srv/user"), "/srv/user/.config/herdr-pocket");
    assert.equal(configDir({}, true, "C:\\Users\\example"), "C:\\Users\\example\\AppData\\Roaming\\herdr-pocket");
    assert.equal(configDir({ APPDATA: "E:\\Roaming" }, true, "C:\\Users\\example"), "E:\\Roaming\\herdr-pocket");

    assert.equal(stateDir({ HERDR_POCKET_STATE: "/custom/state" }, false, "/srv/user"), "/custom/state");
    assert.equal(stateDir({}, false, "/srv/user"), "/srv/user/.local/state/herdr-pocket");
    assert.equal(stateDir({}, true, "C:\\Users\\example"), "C:\\Users\\example\\AppData\\Local\\herdr-pocket");
    assert.equal(stateDir({ LOCALAPPDATA: "E:\\Local" }, true, "C:\\Users\\example"), "E:\\Local\\herdr-pocket");

    assert.equal(appData({ APPDATA: "" }, "C:\\Users\\example"), "C:\\Users\\example\\AppData\\Roaming");
    assert.equal(localAppData({ LOCALAPPDATA: "" }, "C:\\Users\\example"), "C:\\Users\\example\\AppData\\Local");

    const env = { HERDR_POCKET_HOME: "/x/home", HERDR_POCKET_STATE: "/x/state" };
    assert.equal(clientConfigPath(env), join("/x/home", "config.json"));
    assert.equal(sourceCachePath(env), join("/x/state", "sources.json"));
  });
});

describe("safety: clientconfig disk persistence & BOM/corrupt recovery", () => {
  test("readClientConfig handles missing, empty, UTF-8 BOM, non-object JSON, and corrupt JSON cleanly", () => {
    const dir = makeTemp();
    const p = join(dir, "config.json");

    // Missing file
    const missing = readClientConfig(p);
    assert.equal(missing.exists, false);
    assert.equal(missing.raw, null);
    assert.equal(missing.broken, undefined);

    // Empty / whitespace file treated as empty object
    writeFileSync(p, "   \n  ");
    const empty = readClientConfig(p);
    assert.equal(empty.exists, true);
    assert.deepEqual(empty.raw, {});
    assert.equal(empty.broken, undefined);

    // UTF-8 BOM + valid JSON
    writeFileSync(p, `\uFEFF${JSON.stringify({ version: 1, update: { region: "cn" } })}`);
    const bom = readClientConfig(p);
    assert.equal(bom.config.update.region, "cn");
    assert.equal(bom.broken, undefined);

    // Non-object valid JSON (array)
    writeFileSync(p, "[1, 2, 3]");
    const arr = readClientConfig(p);
    assert.equal(arr.exists, true);
    assert.equal(arr.raw, null);
    assert.ok(arr.problems.some((x) => x.level === "error"));

    // Corrupt JSON
    writeFileSync(p, "{invalid");
    const bad = readClientConfig(p);
    assert.equal(bad.exists, true);
    assert.ok(bad.broken);
    assert.throws(() => setClientConfigValue("update.region", "cn", p), /not valid JSON/);
    assert.equal(readFileSync(p, "utf8"), "{invalid", "corrupt file must not be overwritten");

    // Atomic write leaves no temp files behind
    rmSync(p);
    writeClientConfig({ version: 1, logging: { level: "warn" } }, p);
    assert.deepEqual(readdirSync(dir), ["config.json"]);
    assert.equal(readClientConfig(p).config.logging.level, "warn");
  });

  test("currentClientConfig refreshes when maxAgeMs is 0 and respects HERDR_POCKET_HOME", () => {
    const dir = makeTemp();
    const prevHome = process.env.HERDR_POCKET_HOME;
    try {
      process.env.HERDR_POCKET_HOME = dir;
      setClientConfigValue("logging.level", "debug");
      assert.equal(currentClientConfig(0).config.logging.level, "debug");
      setClientConfigValue("logging.level", "error");
      assert.equal(currentClientConfig(0).config.logging.level, "error");
    } finally {
      if (prevHome === undefined) delete process.env.HERDR_POCKET_HOME;
      else process.env.HERDR_POCKET_HOME = prevHome;
    }
  });
});

describe("safety: source cache, planUrls & raceSources behavior", () => {
  test("readSourceCache/writeSourceCache handle missing, corrupt, and atomic writes", () => {
    const dir = makeTemp();
    const cacheFile = join(dir, "nested", "sources.json");
    assert.equal(readSourceCache(cacheFile), undefined);

    writeSourceCache({ region: "cn", winner: "https://ghfast.top/", at: 12345 }, cacheFile);
    assert.deepEqual(readSourceCache(cacheFile), { region: "cn", winner: "https://ghfast.top/", at: 12345 });
    assert.deepEqual(readdirSync(join(dir, "nested")), ["sources.json"]);

    writeFileSync(cacheFile, "corrupt{{{");
    assert.equal(readSourceCache(cacheFile), undefined);

    assert.deepEqual(
      planUrls({ decision: { region: "global", reason: "default", timeZone: "UTC" }, order: [DIRECT_SOURCE, "https://m.example.com/"] }, "https://github.com/o/r"),
      ["https://github.com/o/r", "https://m.example.com/https://github.com/o/r"],
    );
  });

  test("raceSources handles empty order, all failures, non-Error rejection clipping, and immediate winner", async () => {
    const empty = await raceSources([], async () => "x");
    assert.deepEqual(empty, { probes: [], ms: 0 });

    const longErr = `${"E".repeat(250)}\nsecond line ignored`;
    const failed = await raceSources(["a", "b"], async (src) => {
      if (src === "a") throw new Error(longErr);
      throw "plain-string-error";
    });
    assert.equal(failed.winner, undefined);
    assert.equal(failed.value, undefined);
    assert.equal(failed.probes.length, 2);
    const pa = failed.probes.find((p) => p.source === "a")!;
    assert.equal(pa.ok, false);
    assert.equal(pa.error?.length, 160);
    assert.equal(failed.probes.find((p) => p.source === "b")?.error, "plain-string-error");

    const single = await raceSources(["only"], async () => 42);
    assert.equal(single.winner, "only");
    assert.equal(single.value, 42);
    assert.equal(single.probes.length, 1);
  });
});

describe("safety: semver, sumFor, readVersion, findLayout, fileMentions & checkSummary", () => {
  test("PBT (150 seeded triples): update compareVersions is reflexive, antisymmetric, and transitive", () => {
    const rng = createRng(0x5e34e2);
    const pres = ["", "-alpha.1", "-alpha.2", "-alpha.10", "-beta.1", "-rc.2", "-rc.10"];
    const builds = ["", "+build.1", "+meta-9"];
    const genVer = () => {
      const maj = Math.floor(rng() * 3);
      const min = Math.floor(rng() * 4);
      const pat = Math.floor(rng() * 4);
      const pre = pres[Math.floor(rng() * pres.length)]!;
      const build = builds[Math.floor(rng() * builds.length)]!;
      const prefix = rng() < 0.25 ? "v" : "";
      return `${prefix}${maj}.${min}.${pat}${pre}${build}`;
    };

    for (let i = 0; i < 150; i++) {
      const a = genVer();
      const b = genVer();
      const c = genVer();
      assert.equal(compareVersions(a, a), 0, `reflexivity failed for ${a}`);
      const ab = compareVersions(a, b);
      const ba = compareVersions(b, a);
      assert.equal(ab, ba === 0 ? 0 : -ba, `antisymmetry failed for ${a} vs ${b}`);
      const bc = compareVersions(b, c);
      const ac = compareVersions(a, c);
      if (ab <= 0 && bc <= 0) {
        assert.ok(ac <= 0, `transitivity failed: ${a} <= ${b} <= ${c} but cmp(a,c)=${ac}`);
      }
      if (ab === 0 && bc === 0) {
        assert.equal(ac, 0, `equivalence transitivity failed: ${a} == ${b} == ${c}`);
      }
    }
  });

  test("sumFor handles CRLF, uppercase hashes, binary * markers, path prefixes, and manifest JSON", () => {
    const hUpper = "ABCDEF0123456789".repeat(4);
    const hLower = hUpper.toLowerCase();
    const listing = `# comment line\r\n${hUpper} *dist/herdr-pocket-1.2.3.tar.gz\r\nnot-a-hash  file.txt\r\n`;
    assert.equal(sumFor(listing, "herdr-pocket-1.2.3.tar.gz"), hLower);
    assert.equal(sumFor(listing, "missing.tar.gz"), undefined);
    assert.equal(sumFor("", "herdr-pocket-1.2.3.tar.gz"), undefined);
  });

  test("readVersion, findLayout, fileMentions, checkSummary, autoCheckEnabled & watchForUpdates", () => {
    const dir = makeTemp();
    assert.equal(readVersion(join(dir, "nope")), "0.0.0");
    writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "" }));
    assert.equal(readVersion(dir), "0.0.0");
    writeFileSync(join(dir, "package.json"), "{broken");
    assert.equal(readVersion(dir), "0.0.0");
    writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "3.2.1" }));
    assert.equal(readVersion(dir), "3.2.1");

    // findLayout: managed install, docker env, unmanaged dir
    const root = makeManagedRoot(makeTemp(), "1.0.0");
    assert.deepEqual(findLayout(join(root, "releases", "1.0.0")), { root });

    const unmanaged = makeTemp();
    assert.throws(() => findLayout(unmanaged), /not installed by the install script/);

    const origInstall = process.env.HERDR_POCKET_INSTALL;
    try {
      process.env.HERDR_POCKET_INSTALL = "docker";
      assert.throws(() => findLayout(unmanaged), /Docker/);
    } finally {
      if (origInstall === undefined) delete process.env.HERDR_POCKET_INSTALL;
      else process.env.HERDR_POCKET_INSTALL = origInstall;
    }

    // fileMentions UTF-8, missing file, case sensitivity
    const f = join(dir, "svc.unit");
    writeFileSync(f, "ExecStart=/opt/HerdrPocket/current/cli.ts\n", "utf8");
    assert.equal(fileMentions(f, "/opt/HerdrPocket", false), true);
    assert.equal(fileMentions(f, "/opt/herdrpocket", false), false);
    assert.equal(fileMentions(join(dir, "missing.unit"), "/opt", false), false);

    // checkSummary formatting
    const summary = checkSummary({
      current: "1.0.0",
      newer: true,
      latest: {
        version: "1.1.0",
        tag: "v1.1.0",
        page: "https://github.com/Crosery/herdr-pocket/releases/tag/v1.1.0",
        assets: {},
        tarball: "https://github.com/Crosery/herdr-pocket/archive/refs/tags/v1.1.0.tar.gz",
        via: "github.com",
        ms: 42,
        how: "race",
        region: { region: "global", reason: "default", timeZone: "UTC" },
        probes: [
          { source: DIRECT_SOURCE, ok: true, ms: 42 },
          { source: "https://ghfast.top/", ok: false, ms: 100, error: "timeout" },
        ],
      },
    });
    assert.equal(summary.newer, true);
    assert.equal(summary.probes, "github.com=42ms ghfast.top=x(timeout)");

    // autoCheckEnabled & watchForUpdates respect HERDR_POCKET_UPDATE_CHECK=0 without leaking timers
    const origCheck = process.env.HERDR_POCKET_UPDATE_CHECK;
    try {
      for (const off of ["0", "false", "OFF", "no"]) {
        process.env.HERDR_POCKET_UPDATE_CHECK = off;
        assert.equal(autoCheckEnabled(), false);
        const stop = watchForUpdates(() => {}, "herdr-pocket update", { firstMs: 60_000, everyMs: 60_000 });
        stop();
      }
    } finally {
      if (origCheck === undefined) delete process.env.HERDR_POCKET_UPDATE_CHECK;
      else process.env.HERDR_POCKET_UPDATE_CHECK = origCheck;
    }

    // sourcesFor leaves non-GitHub URLs untouched
    assert.deepEqual(sourcesFor("https://cdn.example.com/file.tar.gz"), ["https://cdn.example.com/file.tar.gz"]);
  });
});

describe("safety: update lock lifecycle, rollback guards & version-mismatch protection", () => {
  test("update rejects active lock, reclaims stale (>30m) lock, and rejects mismatched inner package.json version", async () => {
    const dir = makeTemp();
    const root = makeManagedRoot(dir, "1.0.0");
    const bundle = makeFakeBundle(dir, "1.1.0");
    const lockPath = join(root, ".update.lock");

    // Fresh lock blocks concurrent update
    mkdirSync(lockPath);
    await assert.rejects(
      update({ service: "host", from: bundle, restart: false, layout: { root }, log: () => {} }),
      /another update is running/,
    );

    // Stale lock (> 30 min old) is reclaimed automatically
    const staleDate = new Date(Date.now() - 35 * 60_000);
    utimesSync(lockPath, staleDate, staleDate);
    const res = await update({ service: "host", from: bundle, restart: false, layout: { root }, log: () => {} });
    assert.deepEqual([res.from, res.to, res.changed], ["1.0.0", "1.1.0", true]);
    assert.equal(existsSync(lockPath), false, "lock must be released after update");

    // Rollback fails cleanly when previous target is missing
    const freshRoot = makeManagedRoot(makeTemp(), "2.0.0");
    assert.throws(() => rollback({ service: "host", restart: false, layout: { root: freshRoot }, log: () => {} }), /no earlier version/);
    setLink(freshRoot, "previous", "releases/deleted-version");
    assert.throws(() => rollback({ service: "host", restart: false, layout: { root: freshRoot }, log: () => {} }), /no earlier version/);

    // Server serving bundle whose inner package.json disagrees with declared release version is rejected
    const badBundle = makeFakeBundle(dir, "1.2.0", "9.9.9", true);
    const badSha = createHash("sha256").update(readFileSync(badBundle)).digest("hex");
    let server: Server | undefined;
    const origApi = process.env.HERDR_POCKET_API;
    const origRepo = process.env.HERDR_POCKET_REPO;
    try {
      server = createServer((req, res) => {
        if (req.url === "/repos/acme/pocket/releases/latest") {
          res.setHeader("Content-Type", "application/json");
          res.end(
            JSON.stringify({
              tag_name: "v1.2.0",
              assets: [
                { name: ASSETS.bundle("1.2.0"), browser_download_url: `${base}/bundle` },
                { name: ASSETS.checksums, browser_download_url: `${base}/sums` },
              ],
            }),
          );
        } else if (req.url === "/bundle") res.end(readFileSync(badBundle));
        else if (req.url === "/sums") res.end(`${badSha}  ${ASSETS.bundle("1.2.0")}\n`);
        else res.writeHead(404).end();
      });
      await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
      const addr = server.address();
      const base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
      process.env.HERDR_POCKET_API = base;
      process.env.HERDR_POCKET_REPO = "acme/pocket";

      await assert.rejects(
        update({ service: "host", restart: false, layout: { root }, log: () => {} }),
        /expected 1\.2\.0/,
      );
      assert.equal(linkTarget(root, "current"), "releases/1.1.0");
    } finally {
      server?.close();
      if (origApi === undefined) delete process.env.HERDR_POCKET_API;
      else process.env.HERDR_POCKET_API = origApi;
      if (origRepo === undefined) delete process.env.HERDR_POCKET_REPO;
      else process.env.HERDR_POCKET_REPO = origRepo;
    }
  });

  test("latestRelease / checkForUpdate handle API 404, 500, missing tag_name, and force reinstall", async () => {
    const dir = makeTemp();
    const root = makeManagedRoot(dir, "2.0.0");
    const bundle = makeFakeBundle(dir, "2.0.0");
    const sha = createHash("sha256").update(readFileSync(bundle)).digest("hex");
    let mode: "404" | "500" | "notag" | "ok" = "404";
    const origApi = process.env.HERDR_POCKET_API;
    const origRepo = process.env.HERDR_POCKET_REPO;
    const origHome = process.env.HERDR_POCKET_HOME;
    const origState = process.env.HERDR_POCKET_STATE;

    const server = createServer((req, res) => {
      if (req.url === "/repos/acme/pocket/releases/latest") {
        if (mode === "404") return void res.writeHead(404).end();
        if (mode === "500") return void res.writeHead(500).end("boom");
        res.setHeader("Content-Type", "application/json");
        if (mode === "notag") return void res.end(JSON.stringify({ html_url: `${base}/r` }));
        return void res.end(
          JSON.stringify({
            tag_name: "v2.0.0",
            assets: [
              { name: ASSETS.bundle("2.0.0"), browser_download_url: `${base}/bundle` },
              { name: ASSETS.checksums, browser_download_url: `${base}/sums` },
            ],
          }),
        );
      }
      if (req.url === "/bundle") return void res.end(readFileSync(bundle));
      if (req.url === "/sums") return void res.end(`${sha}  ${ASSETS.bundle("2.0.0")}\n`);
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address();
    const base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;

    try {
      process.env.HERDR_POCKET_API = base;
      process.env.HERDR_POCKET_REPO = "acme/pocket";
      process.env.HERDR_POCKET_HOME = dir;
      process.env.HERDR_POCKET_STATE = dir;

      await assert.rejects(latestRelease(), /no published release found/);
      mode = "500";
      await assert.rejects(latestRelease(), /GitHub answered 500/);
      mode = "notag";
      await assert.rejects(latestRelease(), /without a tag/);

      mode = "ok";
      const chk = await checkForUpdate("1.9.9");
      assert.equal(chk.newer, true);
      assert.equal(chk.latest.version, "2.0.0");
      assert.equal(chk.latest.how, "api");

      const noop = await update({ service: "host", restart: false, layout: { root }, log: () => {} });
      assert.deepEqual([noop.from, noop.to, noop.changed], ["2.0.0", "2.0.0", false]);

      const forced = await update({ service: "host", force: true, restart: false, layout: { root }, log: () => {} });
      assert.equal(forced.changed, true);
      assert.match(linkTarget(root, "current") ?? "", /^releases\/2\.0\.0\+/);

      // sourcePlan honors cached winner TTL boundary
      writeSourceCache({ region: "global", winner: "https://gh-proxy.com/", at: 1000 }, sourceCachePath({ HERDR_POCKET_STATE: dir }));
      const origMirror = process.env.HERDR_POCKET_MIRROR;
      try {
        process.env.HERDR_POCKET_MIRROR = "0";
        assert.equal(sourcePlan(process.env, 1000 + 24 * 3600_000 - 1).cached, "https://gh-proxy.com/");
        assert.equal(sourcePlan(process.env, 1000 + 24 * 3600_000).cached, undefined);
      } finally {
        if (origMirror === undefined) delete process.env.HERDR_POCKET_MIRROR;
        else process.env.HERDR_POCKET_MIRROR = origMirror;
      }
    } finally {
      server.close();
      if (origApi === undefined) delete process.env.HERDR_POCKET_API;
      else process.env.HERDR_POCKET_API = origApi;
      if (origRepo === undefined) delete process.env.HERDR_POCKET_REPO;
      else process.env.HERDR_POCKET_REPO = origRepo;
      if (origHome === undefined) delete process.env.HERDR_POCKET_HOME;
      else process.env.HERDR_POCKET_HOME = origHome;
      if (origState === undefined) delete process.env.HERDR_POCKET_STATE;
      else process.env.HERDR_POCKET_STATE = origState;
    }
  });
});
