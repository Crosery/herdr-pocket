import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { WebSocket } from "ws";
import { buildReleaseManifest, type ServerFrame } from "@herdr-pocket/protocol";
import { Relay } from "../src/server.ts";

const VERSION_STABLE_BASE = "99.3.11";
const VERSION_BETA_ONE = "99.3.12-beta.1";
const VERSION_BETA_TWO = "99.3.12-beta.2";
const VERSION_BETA_TEN = "99.3.12-beta.10";
const VERSION_STABLE_NEXT = "99.3.12";

const tempDirs: string[] = [];
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function manifestJson(ver: string): string {
  return JSON.stringify(
    buildReleaseManifest({
      releaseVersion: ver,
      sums: {
        [`herdr-pocket-${ver}-macos-arm64.dmg`]: sha256(`dmg-${ver}`),
        [`herdr-pocket-${ver}-android-arm64.apk`]: sha256(`apk-${ver}`),
        [`herdr-pocket-${ver}.tar.gz`]: sha256(`bundle-${ver}`),
      },
    }),
  );
}

test("Relay /v1/releases/latest and /v1/updates/latest isolate stable vs beta caches without cross-contamination", async () => {
  let latestStable = VERSION_STABLE_BASE;
  let ghReleases = [
    { tag_name: `v${VERSION_BETA_TWO}`, draft: false, prerelease: true, body: "Beta 2 notes" },
    { tag_name: `v${VERSION_BETA_TEN}`, draft: false, prerelease: true, body: "Beta 10 notes" },
    { tag_name: `v${VERSION_BETA_ONE}`, draft: false, prerelease: true, body: "Beta 1 notes" },
    { tag_name: `v${VERSION_STABLE_BASE}`, draft: false, prerelease: false, body: "Stable 11 notes" },
  ];

  const upstream = createServer((req, res) => {
    const u = req.url ?? "";
    if (u === "/repos/Crosery/herdr-pocket/releases/latest") {
      const body = JSON.stringify({
        tag_name: `v${latestStable}`,
        draft: false,
        prerelease: false,
        body: `Stable ${latestStable} notes`,
      });
      res.writeHead(200, { "Content-Type": "application/json" }).end(body);
      return;
    }
    if (u.startsWith("/repos/Crosery/herdr-pocket/releases?per_page=")) {
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(ghReleases));
      return;
    }
    if (u === "/latest/RELEASE-MANIFEST.json") {
      res.writeHead(200, { "Content-Type": "application/json" }).end(manifestJson(latestStable));
      return;
    }
    if (u === "/latest/RELEASE-NOTES.md") {
      res.writeHead(200, { "Content-Type": "text/plain" }).end(`# Stable ${latestStable}\n- Official release`);
      return;
    }
    const verManifestMatch = /^\/v([^/]+)\/RELEASE-MANIFEST\.json$/.exec(u);
    if (verManifestMatch) {
      res.writeHead(200, { "Content-Type": "application/json" }).end(manifestJson(verManifestMatch[1]!));
      return;
    }
    const verNotesMatch = /^\/v([^/]+)\/RELEASE-NOTES\.md$/.exec(u);
    if (verNotesMatch) {
      res.writeHead(200, { "Content-Type": "text/plain" }).end(`# Release ${verNotesMatch[1]}\n- Notes for ${verNotesMatch[1]}`);
      return;
    }
    res.writeHead(404).end();
  });

  const upPort = await new Promise<number>((resolve) =>
    upstream.listen(0, "127.0.0.1", () => resolve((upstream.address() as { port: number }).port)),
  );
  const upBase = `http://127.0.0.1:${upPort}`;
  const adminToken = "admin-beta-channel-0123456789abcdef";
  const relay = new Relay({
    dbPath: join(makeTempDir("hp-rel-beta-db-"), "relay.db"),
    adminToken,
    releaseCacheDir: makeTempDir("hp-rel-beta-cache-"),
    releaseUpstreamBases: [upBase],
    releaseGithubApiBase: upBase,
    releasePollIntervalMs: 0,
    log: () => {},
  });
  const port = await relay.listen(0, "127.0.0.1");
  const base = `http://127.0.0.1:${port}`;

  try {
    // Pair a WebSocket viewer to confirm beta queries NEVER trigger global release_update broadcasts
    const codeRes = await fetch(`${base}/v1/pair/codes`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ kind: "viewer" }),
    });
    const { code } = (await codeRes.json()) as { code: string };
    const pairRes = await fetch(`${base}/v1/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code, name: "Stable Viewer", kind: "viewer" }),
    });
    const { token } = (await pairRes.json()) as { token: string };

    const receivedReleases: string[] = [];
    const ws = new WebSocket(`${base.replace("http", "ws")}/v1/ws?token=${encodeURIComponent(token)}`);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timeout waiting for welcome")), 3000);
      ws.on("message", (raw) => {
        const frame = JSON.parse(raw.toString()) as ServerFrame;
        if (frame.type === "welcome") {
          clearTimeout(timer);
          resolve();
        } else if (frame.type === "release_update") {
          receivedReleases.push(frame.version);
        }
      });
    });

    // 1. Query beta channel via /v1/updates/latest?channel=beta -> gets 99.3.12-beta.10 (NOT beta.2)
    const betaRes = await fetch(`${base}/v1/updates/latest?channel=beta&refresh=1`);
    assert.equal(betaRes.status, 200);
    const betaJson = (await betaRes.json()) as {
      ok: boolean;
      channel: string;
      latest: string;
      prerelease: boolean;
      manifest: { releaseVersion: string } | null;
      notes: string | null;
    };
    assert.equal(betaJson.ok, true);
    assert.equal(betaJson.channel, "beta");
    assert.equal(betaJson.latest, VERSION_BETA_TEN);
    assert.equal(betaJson.prerelease, true);
    assert.equal(betaJson.manifest?.releaseVersion, VERSION_BETA_TEN);
    assert.match(betaJson.notes ?? "", /Beta 10|99\.3\.12-beta\.10/);

    // 2. Immediately query default stable endpoint -> MUST return 99.3.11 (zero beta contamination!)
    const stableRes = await fetch(`${base}/v1/releases/latest`);
    assert.equal(stableRes.status, 200);
    const stableJson = (await stableRes.json()) as {
      ok: boolean;
      channel: string;
      latest: string;
      prerelease: boolean;
      manifest: { releaseVersion: string } | null;
    };
    assert.equal(stableJson.ok, true);
    assert.equal(stableJson.channel, "stable");
    assert.equal(stableJson.latest, VERSION_STABLE_BASE);
    assert.equal(stableJson.prerelease, false);
    assert.equal(stableJson.manifest?.releaseVersion, VERSION_STABLE_BASE);

    // Beta query must NOT have broadcast a release_update frame to stable WebSocket viewers!
    await new Promise((r) => setTimeout(r, 60));
    assert.deepEqual(
      receivedReleases.filter((v) => v.includes("-")),
      [],
      "beta prerelease must NEVER be broadcast to WebSocket clients",
    );

    // 3. Ship stable 99.3.12 -> BOTH stable and beta channels resolve 99.3.12 (prerelease: false)
    latestStable = VERSION_STABLE_NEXT;
    ghReleases = [
      { tag_name: `v${VERSION_STABLE_NEXT}`, draft: false, prerelease: false, body: "Official 99.3.12" },
      ...ghReleases,
    ];

    const betaAfterStable = await (await fetch(`${base}/v1/updates/latest?channel=beta&refresh=1`)).json() as {
      channel: string;
      latest: string;
      prerelease: boolean;
    };
    assert.equal(betaAfterStable.channel, "beta");
    assert.equal(betaAfterStable.latest, VERSION_STABLE_NEXT);
    assert.equal(betaAfterStable.prerelease, false);

    const stableAfterStable = await (await fetch(`${base}/v1/releases/latest?refresh=1`)).json() as {
      channel: string;
      latest: string;
      prerelease: boolean;
    };
    assert.equal(stableAfterStable.channel, "stable");
    assert.equal(stableAfterStable.latest, VERSION_STABLE_NEXT);
    assert.equal(stableAfterStable.prerelease, false);

    await new Promise((r) => setTimeout(r, 60));
    assert.ok(receivedReleases.includes(VERSION_STABLE_NEXT), "stable release should broadcast release_update");

    ws.close();
  } finally {
    await relay.close();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});
