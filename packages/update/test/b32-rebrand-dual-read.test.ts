import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { describe, test } from "node:test";
import {
  ASSETS,
  IS_WINDOWS,
  SERVICES,
  autoCheckEnabled,
  configDir,
  currentRegion,
  currentUpdateChannel,
  repo,
  resolveBundleAsset,
  serviceRestartCandidates,
  setLink,
  stateDir,
  update,
} from "../src/index.ts";
import { planCarriedReleaseAssets, renderLatestDownloadsMarkdown } from "../../../scripts/sync-carried-release-assets.mjs";
import { parseReleaseManifest, resolvePreferredAssetFileName } from "@herdr-pocket/protocol";

function sha256File(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function makeBundle(dir: string, fileName: string, version: string): string {
  const stage = join(dir, `stage-${version}`);
  mkdirSync(join(stage, "apps/hostd/src"), { recursive: true });
  writeFileSync(join(stage, "package.json"), JSON.stringify({ name: "herdr-pocket", version }));
  writeFileSync(join(stage, "apps/hostd/src/cli.ts"), `console.log(${JSON.stringify(version)});\n`);
  const out = join(dir, fileName);
  const r = spawnSync("tar", ["-czf", out, "-C", dir, `stage-${version}`], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return out;
}

describe("b32 Atmamis dual-read paths & one-time config migration", () => {
  test("prefers ~/.config/atmamis by default and honors ATMAMIS_HOME > ATMA_HOME > HERDR_POCKET_HOME", () => {
    assert.equal(configDir({}, false, "/workspace/demo-user"), "/workspace/demo-user/.config/atmamis");
    assert.equal(configDir({}, true, "C:\\Users\\demo"), "C:\\Users\\demo\\AppData\\Roaming\\atmamis");
    assert.equal(stateDir({}, false, "/workspace/demo-user"), "/workspace/demo-user/.local/state/atmamis");
    assert.equal(stateDir({}, true, "C:\\Users\\demo"), "C:\\Users\\demo\\AppData\\Local\\atmamis");

    assert.equal(
      configDir(
        { ATMAMIS_HOME: "/a", ATMA_HOME: "/b", HERDR_POCKET_HOME: "/c" },
        false,
        "/workspace/demo-user",
      ),
      "/a",
    );
    assert.equal(
      configDir({ ATMAMIS_HOME: "  ", ATMA_HOME: "/b", HERDR_POCKET_HOME: "/c" }, false, "/workspace/demo-user"),
      "/b",
    );
    assert.equal(configDir({ HERDR_POCKET_HOME: "/c" }, false, "/workspace/demo-user"), "/c");

    assert.equal(
      stateDir(
        { ATMAMIS_STATE: "/sa", ATMA_STATE: "/sb", HERDR_POCKET_STATE: "/sc" },
        false,
        "/workspace/demo-user",
      ),
      "/sa",
    );
    assert.equal(stateDir({ ATMA_STATE: "/sb", HERDR_POCKET_STATE: "/sc" }, false, "/workspace/demo-user"), "/sb");
    assert.equal(stateDir({ HERDR_POCKET_STATE: "/sc" }, false, "/workspace/demo-user"), "/sc");
  });

  test("copies legacy ~/.config/herdr-pocket once to ~/.config/atmamis without deleting legacy and skips sockets", async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "atmamis-migrate-"));
    let sockServer: ReturnType<typeof createNetServer> | undefined;
    try {
      const legacy = IS_WINDOWS
        ? join(fakeHome, "AppData", "Roaming", "herdr-pocket")
        : join(fakeHome, ".config", "herdr-pocket");
      const primary = IS_WINDOWS
        ? join(fakeHome, "AppData", "Roaming", "atmamis")
        : join(fakeHome, ".config", "atmamis");

      mkdirSync(join(legacy, "nested"), { recursive: true });
      writeFileSync(join(legacy, "hostd.json"), '{"server":"https://pocket.example.com","token":"t1"}\n', {
        mode: 0o600,
      });
      writeFileSync(join(legacy, "config.json"), '{"version":1,"update":{"region":"cn"}}\n', { mode: 0o600 });
      writeFileSync(join(legacy, "nested", "extra.json"), '{"ok":true}\n');
      writeFileSync(join(legacy, "hostd.json.tmp.stale"), "ignore me");

      if (!IS_WINDOWS) {
        const sockPath = join(legacy, "hostd.sock");
        sockServer = createNetServer();
        await new Promise<void>((res, rej) => {
          sockServer!.once("error", rej);
          sockServer!.listen(sockPath, () => res());
        });
      }

      const resolved = configDir({}, IS_WINDOWS, fakeHome);
      assert.equal(resolved, primary);
      assert.equal(existsSync(primary), true, "new atmamis config dir must be created");
      assert.equal(
        readFileSync(join(primary, "hostd.json"), "utf8"),
        '{"server":"https://pocket.example.com","token":"t1"}\n',
      );
      assert.equal(readFileSync(join(primary, "nested", "extra.json"), "utf8"), '{"ok":true}\n');
      assert.equal(existsSync(join(primary, "hostd.sock")), false, "Unix sockets must be skipped during migration");
      assert.equal(existsSync(join(primary, "hostd.json.tmp.stale")), false, "transient temp files must be skipped");
      if (!IS_WINDOWS) {
        assert.equal(statSync(join(primary, "hostd.json")).mode & 0o777, 0o600, "file mode preserved");
      }

      // Legacy directory MUST stay intact (non-destructive migration)
      assert.equal(existsSync(join(legacy, "hostd.json")), true, "legacy directory must not be deleted");

      // Second call must NOT re-copy or overwrite newer edits in atmamis
      writeFileSync(join(primary, "hostd.json"), '{"server":"https://pocket.example.com","token":"t2"}\n');
      assert.equal(configDir({}, IS_WINDOWS, fakeHome), primary);
      assert.equal(
        readFileSync(join(primary, "hostd.json"), "utf8"),
        '{"server":"https://pocket.example.com","token":"t2"}\n',
      );
    } finally {
      if (sockServer) {
        await new Promise<void>((res) => sockServer!.close(() => res()));
      }
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  test("falls back to legacy config dir when migration target parent is read-only", () => {
    if (IS_WINDOWS || process.getuid?.() === 0) return;
    const fakeHome = mkdtempSync(join(tmpdir(), "atmamis-ro-"));
    const cfgParent = join(fakeHome, ".config");
    const legacy = join(cfgParent, "herdr-pocket");
    try {
      mkdirSync(legacy, { recursive: true });
      writeFileSync(join(legacy, "hostd.json"), '{"server":"https://pocket.example.com","token":"ro"}\n');
      chmodSync(cfgParent, 0o500);
      assert.equal(configDir({}, false, fakeHome), legacy);
    } finally {
      chmodSync(cfgParent, 0o700);
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  test("stateDir falls back to existing legacy dir without copying or creating atmamis state dir", () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "atmamis-state-fallback-"));
    try {
      const legacy = IS_WINDOWS
        ? join(fakeHome, "AppData", "Local", "herdr-pocket")
        : join(fakeHome, ".local", "state", "herdr-pocket");
      const primary = IS_WINDOWS
        ? join(fakeHome, "AppData", "Local", "atmamis")
        : join(fakeHome, ".local", "state", "atmamis");
      mkdirSync(legacy, { recursive: true });
      writeFileSync(join(legacy, "sources.json"), "{}");

      assert.equal(stateDir({}, IS_WINDOWS, fakeHome), legacy);
      assert.equal(existsSync(primary), false, "stateDir must not copy or create atmamis dir on legacy fallback");

      mkdirSync(primary, { recursive: true });
      assert.equal(stateDir({}, IS_WINDOWS, fakeHome), primary, "once primary state dir exists, it takes priority");
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });
});

describe("b32 dual-read env variables, service candidates, and release assets", () => {
  test("ATMAMIS_* overrides HERDR_POCKET_* for region, channel, repo, and update check", () => {
    const prevEnv = {
      ATMAMIS_REPO: process.env.ATMAMIS_REPO,
      HERDR_POCKET_REPO: process.env.HERDR_POCKET_REPO,
      ATMAMIS_UPDATE_CHANNEL: process.env.ATMAMIS_UPDATE_CHANNEL,
      HERDR_POCKET_UPDATE_CHANNEL: process.env.HERDR_POCKET_UPDATE_CHANNEL,
      ATMAMIS_UPDATE_CHECK: process.env.ATMAMIS_UPDATE_CHECK,
      HERDR_POCKET_UPDATE_CHECK: process.env.HERDR_POCKET_UPDATE_CHECK,
    };
    try {
      assert.equal(currentRegion({ ATMAMIS_MIRROR: "cn", HERDR_POCKET_MIRROR: "global" }).region, "cn");
      assert.equal(currentRegion({ ATMAMIS_MIRROR: "global", HERDR_POCKET_MIRROR: "cn" }).region, "global");
      assert.equal(currentRegion({ HERDR_POCKET_MIRROR: "cn" }).region, "cn");

      process.env.ATMAMIS_REPO = "ExampleOrg/atmamis-mirror";
      process.env.HERDR_POCKET_REPO = "ExampleOrg/legacy-mirror";
      assert.equal(repo(), "ExampleOrg/atmamis-mirror");
      delete process.env.ATMAMIS_REPO;
      assert.equal(repo(), "ExampleOrg/legacy-mirror");

      process.env.ATMAMIS_UPDATE_CHANNEL = "beta";
      process.env.HERDR_POCKET_UPDATE_CHANNEL = "stable";
      assert.equal(currentUpdateChannel(undefined, "0.3.46"), "beta");
      delete process.env.ATMAMIS_UPDATE_CHANNEL;
      assert.equal(currentUpdateChannel(undefined, "0.3.46"), "stable");

      process.env.ATMAMIS_UPDATE_CHECK = "0";
      process.env.HERDR_POCKET_UPDATE_CHECK = "1";
      assert.equal(autoCheckEnabled(), false);
      process.env.ATMAMIS_UPDATE_CHECK = "1";
      process.env.HERDR_POCKET_UPDATE_CHECK = "0";
      assert.equal(autoCheckEnabled(), true);
      delete process.env.ATMAMIS_UPDATE_CHECK;
      assert.equal(autoCheckEnabled(), false);
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  test("serviceRestartCandidates checks canonical Atmamis service first and legacy Herdr Pocket second", () => {
    assert.equal(SERVICES.hostLaunchd, "com.atmamis.hostd");
    assert.equal(SERVICES.legacyHostLaunchd, "com.herdr-pocket.hostd");
    assert.equal(SERVICES.hostSystemd, "atmamis-hostd.service");
    assert.equal(SERVICES.relaySystemd, "atmamis-relay.service");
    assert.equal(SERVICES.hostWindows, "Atmamis");

    const mac = serviceRestartCandidates("host", "/opt/install", "darwin", {}, "/workspace/demo", 501);
    assert.deepEqual(
      mac.map((c) => c.name),
      ["com.atmamis.hostd", "com.herdr-pocket.hostd"],
    );
    const linux = serviceRestartCandidates("host", "/opt/install", "linux", {}, "/workspace/demo", 1000);
    assert.deepEqual(
      linux.map((c) => c.name),
      ["atmamis-hostd.service", "herdr-pocket-hostd.service"],
    );
    const relay = serviceRestartCandidates("relay", "/opt/install", "linux", {}, "/workspace/demo", 0);
    assert.deepEqual(
      relay.map((c) => c.name),
      ["atmamis-relay.service", "herdr-pocket-relay.service"],
    );
  });

  test("resolveBundleAsset and planCarriedReleaseAssets accept both atmamis-* and herdr-pocket-* and prefer atmamis-*", () => {
    assert.equal(ASSETS.bundle("0.4.0"), "atmamis-0.4.0.tar.gz");
    assert.equal(ASSETS.legacyBundle("0.4.0"), "herdr-pocket-0.4.0.tar.gz");

    assert.deepEqual(
      resolveBundleAsset(
        {
          "herdr-pocket-0.4.0.tar.gz": "https://example.invalid/old",
          "atmamis-0.4.0.tar.gz": "https://example.invalid/new",
        },
        "0.4.0",
      ),
      { name: "atmamis-0.4.0.tar.gz", url: "https://example.invalid/new" },
    );
    assert.deepEqual(
      resolveBundleAsset({ "herdr-pocket-0.4.0.tar.gz": "https://example.invalid/old" }, "0.4.0"),
      { name: "herdr-pocket-0.4.0.tar.gz", url: "https://example.invalid/old" },
    );

    const plan = planCarriedReleaseAssets({
      distFiles: ["atmamis-0.3.46-beta.32.tar.gz"],
      prevManifest: {
        schema: 1,
        releaseVersion: "0.3.46-beta.31",
        updatedAt: "2026-12-31T00:00:00Z",
        channels: {
          "android-arm64": {
            version: "0.3.46-beta.31",
            tag: "v0.3.46-beta.31",
            fileName: "herdr-pocket-0.3.46-beta.31-android-arm64.apk",
            sha256: "a".repeat(64),
          },
        },
      },
      recentReleases: [
        {
          tag_name: "v0.3.46-beta.32",
          draft: false,
          prerelease: true,
          assets: [
            { name: "herdr-pocket-0.3.46-beta.32-macos-arm64.dmg", digest: `sha256:${"b".repeat(64)}` },
            { name: "atmamis-0.3.46-beta.32-macos-arm64.dmg", digest: `sha256:${"c".repeat(64)}` },
          ],
        },
      ],
      currentTag: "v0.3.46-beta.32",
    });
    const byChannel = Object.fromEntries(plan.map((item) => [item.channel, item]));
    assert.equal(byChannel.bundle, undefined);
    assert.equal(byChannel["android-arm64"]?.fileName, "herdr-pocket-0.3.46-beta.31-android-arm64.apk");
    assert.equal(byChannel["macos-arm64"]?.fileName, "atmamis-0.3.46-beta.32-macos-arm64.dmg");
  });

  test("update() upgrades cleanly from both legacy herdr-pocket-*.tar.gz and canonical atmamis-*.tar.gz releases", async () => {
    const work = mkdtempSync(join(tmpdir(), "atmamis-upd-dual-"));
    const root = join(work, "install");
    mkdirSync(join(root, "releases/0.3.45"), { recursive: true });
    writeFileSync(join(root, "releases/0.3.45/package.json"), JSON.stringify({ name: "herdr-pocket", version: "0.3.45" }));
    setLink(root, "current", "releases/0.3.45");

    const legacyBundle = makeBundle(work, "herdr-pocket-0.3.46.tar.gz", "0.3.46");
    const newBundle = makeBundle(work, "atmamis-0.3.47.tar.gz", "0.3.47");
    let activeRelease: { version: string; assetName: string; bundlePath: string } = {
      version: "0.3.46",
      assetName: "herdr-pocket-0.3.46.tar.gz",
      bundlePath: legacyBundle,
    };

    let activeRepo: "atmamis/atmamis" | "Crosery/herdr-pocket" = "Crosery/herdr-pocket";
    const apiHits: string[] = [];

    const server = createHttpServer((req, res) => {
      const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      if (req.url?.startsWith("/repos/")) apiHits.push(req.url);
      if (req.url === `/repos/${activeRepo}/releases/latest`) {
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            tag_name: `v${activeRelease.version}`,
            assets: [
              { name: activeRelease.assetName, browser_download_url: `${base}/dl/${activeRelease.assetName}` },
              { name: "SHA256SUMS", browser_download_url: `${base}/dl/SHA256SUMS` },
            ],
          }),
        );
        return;
      }
      if (req.url === "/dl/SHA256SUMS") {
        res.end(`${sha256File(activeRelease.bundlePath)}  ${activeRelease.assetName}\n`);
        return;
      }
      if (req.url === `/dl/${activeRelease.assetName}`) {
        res.end(readFileSync(activeRelease.bundlePath));
        return;
      }
      res.statusCode = 404;
      res.end("not found");
    });

    const prevApi = process.env.ATMAMIS_API;
    const prevLegacyApi = process.env.HERDR_POCKET_API;
    try {
      await new Promise<void>((res) => server.listen(0, "127.0.0.1", () => res()));
      const port = (server.address() as { port: number }).port;
      process.env.ATMAMIS_API = `http://127.0.0.1:${port}`;
      delete process.env.HERDR_POCKET_API;

      // 1) Upgrade from legacy herdr-pocket-0.3.46.tar.gz while only legacy Crosery/herdr-pocket API responds (atmamis/atmamis -> 404 fallback)
      const r1 = await update({ service: "host", layout: { root }, restart: false, log: () => {} });
      assert.equal(r1.changed, true);
      assert.equal(r1.to, "0.3.46");
      assert.deepEqual(apiHits.slice(0, 2), [
        "/repos/atmamis/atmamis/releases/latest",
        "/repos/Crosery/herdr-pocket/releases/latest",
      ]);

      // 2) Upgrade to canonical atmamis-0.3.47.tar.gz directly from atmamis/atmamis API
      activeRepo = "atmamis/atmamis";
      activeRelease = { version: "0.3.47", assetName: "atmamis-0.3.47.tar.gz", bundlePath: newBundle };
      const r2 = await update({ service: "host", layout: { root }, restart: false, log: () => {} });
      assert.equal(r2.changed, true);
      assert.equal(r2.from, "0.3.46");
      assert.equal(r2.to, "0.3.47");
      assert.equal(apiHits[apiHits.length - 1], "/repos/atmamis/atmamis/releases/latest");
    } finally {
      if (prevApi === undefined) delete process.env.ATMAMIS_API;
      else process.env.ATMAMIS_API = prevApi;
      if (prevLegacyApi === undefined) delete process.env.HERDR_POCKET_API;
      else process.env.HERDR_POCKET_API = prevLegacyApi;
      await new Promise<void>((res) => server.close(() => res()));
      rmSync(work, { recursive: true, force: true });
    }
  });

  test("build-release-manifest emits transition manifest readable by BOTH <= beta.31 and >= beta.32 clients", () => {
    const work = mkdtempSync(join(tmpdir(), "atmamis-transition-manifest-"));
    try {
      const distDir = join(work, "dist");
      const outPath = join(work, "RELEASE-MANIFEST.json");
      mkdirSync(distDir, { recursive: true });
      const payload = "identical-transition-binary-bytes";
      writeFileSync(join(distDir, "atmamis-0.3.46-beta.32-macos-arm64.dmg"), payload);
      writeFileSync(join(distDir, "herdr-pocket-0.3.46-beta.32-macos-arm64.dmg"), payload);
      writeFileSync(join(distDir, "atmamis-0.3.46-beta.32-android-arm64.apk"), "new-only-apk");

      const r = spawnSync(
        process.execPath,
        [
          join(import.meta.dirname, "../../../scripts/build-release-manifest.mjs"),
          "--version",
          "0.3.46-beta.32",
          "--dist",
          distDir,
          "--out",
          outPath,
        ],
        { encoding: "utf8" },
      );
      assert.equal(r.status, 0, r.stderr);
      const rawText = readFileSync(outPath, "utf8");
      const rawJson = JSON.parse(rawText);

      // Shipped <= beta.31 rule: fileName starts with herdr-pocket- when paired alias exists
      assert.equal(rawJson.channels["macos-arm64"].fileName, "herdr-pocket-0.3.46-beta.32-macos-arm64.dmg");
      assert.equal(rawJson.channels["macos-arm64"].atmamisFileName, "atmamis-0.3.46-beta.32-macos-arm64.dmg");
      // Post-transition single canonical file
      assert.equal(rawJson.channels["android-arm64"].fileName, "atmamis-0.3.46-beta.32-android-arm64.apk");
      assert.equal(rawJson.channels["android-arm64"].atmamisFileName, undefined);

      // New adaptive client preserves wire fileName without in-place mutation and prefers canonical via resolvePreferredAssetFileName
      const parsed = parseReleaseManifest(rawText);
      assert.equal(parsed?.channels["macos-arm64"]?.fileName, "herdr-pocket-0.3.46-beta.32-macos-arm64.dmg");
      assert.equal(parsed?.channels["macos-arm64"]?.atmamisFileName, "atmamis-0.3.46-beta.32-macos-arm64.dmg");
      assert.equal(parsed?.channels["macos-arm64"]?.legacyFileName, "herdr-pocket-0.3.46-beta.32-macos-arm64.dmg");
      assert.equal(resolvePreferredAssetFileName(parsed!.channels["macos-arm64"]!), "atmamis-0.3.46-beta.32-macos-arm64.dmg");
      assert.equal(parsed?.channels["android-arm64"]?.fileName, "atmamis-0.3.46-beta.32-android-arm64.apk");
      assert.equal(resolvePreferredAssetFileName(parsed!.channels["android-arm64"]!), "atmamis-0.3.46-beta.32-android-arm64.apk");

      // Release notes download table displays canonical atmamis-* filenames
      const md = renderLatestDownloadsMarkdown({
        manifest: rawJson,
        repo: "Crosery/herdr-pocket",
        releaseTag: "v0.3.46-beta.32",
      });
      assert.ok(md.includes("atmamis-0.3.46-beta.32-macos-arm64.dmg"));
      assert.ok(!md.includes("herdr-pocket-0.3.46-beta.32-macos-arm64.dmg"));
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});
