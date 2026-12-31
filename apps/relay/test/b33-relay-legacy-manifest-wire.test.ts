import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  parseReleaseManifest,
  resolvePreferredAssetFileName,
  type ReleaseChannelEntry,
  type ReleaseChannelId,
} from "@herdr-pocket/protocol";
import { Relay } from "../src/server.ts";

const tempDirs: string[] = [];

after(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

/**
 * Verbatim frozen `v0.3.46-beta.31` client parser (hardcoded `fileName.startsWith("herdr-pocket-")`).
 * Every Relay `/v1/releases/latest` response MUST remain 100% readable by this frozen client logic.
 */
function parseReleaseManifestFrozenBeta31(raw: string): {
  releaseVersion: string;
  channels: Record<string, { version: string; tag: string; fileName: string; sha256: string }>;
} | null {
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  if (parsed.schema !== 1 || typeof parsed.releaseVersion !== "string") return null;
  const rawChannels = parsed.channels as Record<string, Record<string, unknown>> | undefined;
  if (!rawChannels || typeof rawChannels !== "object") return null;
  const channels: Record<string, { version: string; tag: string; fileName: string; sha256: string }> = {};
  for (const [key, item] of Object.entries(rawChannels)) {
    const version = typeof item?.version === "string" ? item.version.trim().replace(/^v/i, "") : "";
    const fileName = typeof item?.fileName === "string" ? item.fileName.trim() : "";
    const sha = typeof item?.sha256 === "string" ? item.sha256.trim().toLowerCase() : "";
    const tag = typeof item?.tag === "string" && item.tag.trim() ? item.tag.trim() : `v${version}`;
    if (
      !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version) ||
      !/^[0-9a-f]{64}$/i.test(sha) ||
      !fileName.startsWith("herdr-pocket-") ||
      /[\\/]/.test(fileName)
    ) {
      continue;
    }
    channels[key] = { version, tag, fileName, sha256: sha };
  }
  return { releaseVersion: parsed.releaseVersion, channels };
}

const NINE_CHANNELS: ReadonlyArray<readonly [ReleaseChannelId, string]> = [
  ["android-arm64", "-android-arm64.apk"],
  ["ios-arm64", "-ios-arm64.ipa"],
  ["harmonyos-arm64", "-harmonyos-arm64.hap"],
  ["macos-arm64", "-macos-arm64.dmg"],
  ["macos-x64", "-macos-x64.dmg"],
  ["windows-x64-setup", "-windows-x64-setup.exe"],
  ["linux-x64-appimage", "-linux-x64.AppImage"],
  ["linux-x64-deb", "-linux-x64.deb"],
  ["bundle", ".tar.gz"],
];

test("Relay /v1/releases/latest preserves wire herdr-pocket-* fileName for frozen <= beta.31 clients across all 9 channels while exposing atmamisFileName", async () => {
  const ver = "0.3.46-beta.32";
  const dummyHash = sha256(Buffer.from("b32-payload"));
  const upstreamChannels: Record<string, unknown> = {};
  for (const [channel, suffix] of NINE_CHANNELS) {
    upstreamChannels[channel] = {
      version: ver,
      tag: `v${ver}`,
      fileName: `herdr-pocket-${ver}${suffix}`,
      atmamisFileName: `atmamis-${ver}${suffix}`,
      sha256: dummyHash,
      size: 1024,
      updatedAt: "2027-01-01T00:00:00Z",
    };
  }
  const manifestBody = JSON.stringify({
    schema: 1,
    releaseVersion: ver,
    updatedAt: "2027-01-01T00:00:00Z",
    channels: upstreamChannels,
  });

  const upstream = createServer((req, res) => {
    const u = req.url ?? "";
    if (u === "/beta/RELEASE-MANIFEST.json" || u === `/v${ver}/RELEASE-MANIFEST.json`) {
      res.writeHead(200, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(manifestBody) }).end(manifestBody);
      return;
    }
    res.writeHead(404).end();
  });
  const upPort = await new Promise<number>((resolve) =>
    upstream.listen(0, "127.0.0.1", () => resolve((upstream.address() as { port: number }).port)),
  );

  const relay = new Relay({
    dbPath: join(makeTempDir("relay-b33-db-"), "relay.db"),
    releaseCacheDir: makeTempDir("relay-b33-cache-"),
    releaseUpstreamBases: [`http://127.0.0.1:${upPort}`],
    log: () => {},
  });
  const port = await relay.listen(0, "127.0.0.1");
  const base = `http://127.0.0.1:${port}`;

  try {
    const res = await fetch(`${base}/v1/releases/latest?channel=beta&refresh=1`);
    assert.equal(res.status, 200);
    const json = (await res.json()) as { ok: boolean; latest: string; manifest: Record<string, unknown> | null };
    assert.equal(json.ok, true);
    assert.equal(json.latest, ver);
    assert.ok(json.manifest);

    // Feed exact Relay HTTP JSON payload into the frozen v0.3.46-beta.31 parser
    const wireManifestText = JSON.stringify(json.manifest);
    const legacyParsed = parseReleaseManifestFrozenBeta31(wireManifestText);
    assert.ok(legacyParsed);
    assert.equal(Object.keys(legacyParsed.channels).length, 9, "all 9 channels must survive <= beta.31 parser");
    assert.equal(legacyParsed.channels["macos-arm64"]?.version, ver);
    assert.equal(legacyParsed.channels["macos-arm64"]?.fileName, `herdr-pocket-${ver}-macos-arm64.dmg`);
    assert.equal(legacyParsed.channels["android-arm64"]?.version, ver);
    assert.equal(legacyParsed.channels["android-arm64"]?.fileName, `herdr-pocket-${ver}-android-arm64.apk`);

    // Modern adaptive parser + resolvePreferredAssetFileName selects canonical atmamis-* on all 9 channels
    const modernParsed = parseReleaseManifest(wireManifestText);
    assert.ok(modernParsed);
    for (const [channel, suffix] of NINE_CHANNELS) {
      const entry: ReleaseChannelEntry | undefined = modernParsed.channels[channel];
      assert.ok(entry);
      assert.equal(entry.fileName, `herdr-pocket-${ver}${suffix}`);
      assert.equal(resolvePreferredAssetFileName(entry), `atmamis-${ver}${suffix}`);
    }
  } finally {
    await relay.close();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});

test("Relay /v1/releases/download falls back across brand aliases (herdr-pocket <-> atmamis <-> future brand) while preserving SHA-256 & path-traversal rejection", async () => {
  const macBytes = Buffer.from("verified-atmamis-macos-dmg-bytes");
  const macSha = sha256(macBytes);
  const futureBytes = Buffer.from("verified-nova-orbit-macos-dmg-bytes");
  const futureSha = sha256(futureBytes);

  const files = new Map<string, Buffer>([
    // v0.3.46-beta.32 only hosts atmamis-* (no herdr-pocket-* file on upstream)
    ["/v0.3.46-beta.32/SHA256SUMS", Buffer.from(`${macSha}  atmamis-0.3.46-beta.32-macos-arm64.dmg\n${"0".repeat(64)}  atmamis-0.3.46-beta.32-windows-x64.msi\n`)],
    ["/v0.3.46-beta.32/atmamis-0.3.46-beta.32-macos-arm64.dmg", macBytes],
    ["/v0.3.46-beta.32/atmamis-0.3.46-beta.32-windows-x64.msi", Buffer.from("tampered-msi")],
    // v1.2.3 only hosts future brand slug nova-orbit-*
    ["/v1.2.3/SHA256SUMS", Buffer.from(`${futureSha}  nova-orbit-1.2.3-macos-arm64.dmg\n`)],
    ["/v1.2.3/nova-orbit-1.2.3-macos-arm64.dmg", futureBytes],
  ]);

  const upstream = createServer((req, res) => {
    const body = files.get(req.url ?? "");
    if (!body) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "Content-Length": body.length }).end(body);
  });
  const upPort = await new Promise<number>((resolve) =>
    upstream.listen(0, "127.0.0.1", () => resolve((upstream.address() as { port: number }).port)),
  );

  const relay = new Relay({
    dbPath: join(makeTempDir("relay-b33-dl-db-"), "relay.db"),
    releaseCacheDir: makeTempDir("relay-b33-dl-cache-"),
    releaseUpstreamBases: [`http://127.0.0.1:${upPort}`],
    log: () => {},
  });
  const port = await relay.listen(0, "127.0.0.1");
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1) Legacy client requesting herdr-pocket-* transparently falls back to verified atmamis-*
    const legacyRes = await fetch(`${base}/v1/releases/download/v0.3.46-beta.32/herdr-pocket-0.3.46-beta.32-macos-arm64.dmg`);
    assert.equal(legacyRes.status, 200);
    assert.deepEqual(Buffer.from(await legacyRes.arrayBuffer()), macBytes);

    // 2) Future brand slug downloads directly AND serves as fallback for legacy prefix requests
    const futureDirect = await fetch(`${base}/v1/releases/download/v1.2.3/nova-orbit-1.2.3-macos-arm64.dmg`);
    assert.equal(futureDirect.status, 200);
    assert.deepEqual(Buffer.from(await futureDirect.arrayBuffer()), futureBytes);

    const futureFallback = await fetch(`${base}/v1/releases/download/v1.2.3/herdr-pocket-1.2.3-macos-arm64.dmg`);
    assert.equal(futureFallback.status, 200);
    assert.deepEqual(Buffer.from(await futureFallback.arrayBuffer()), futureBytes);

    // 3) Tampered binary MUST still be rejected with 502 (never hidden by fallback)
    const tampered = await fetch(`${base}/v1/releases/download/v0.3.46-beta.32/atmamis-0.3.46-beta.32-windows-x64.msi`);
    assert.equal(tampered.status, 502);

    // 4) Path traversal / invalid filenames MUST still be rejected with 400
    for (const bad of ["..%2Fsecret.dmg", ".hidden.dmg", "-flag.dmg", "evil.sh"]) {
      const r = await fetch(`${base}/v1/releases/download/v1.2.3/${bad}`);
      assert.equal(r.status, 400, `must reject ${bad}`);
    }
  } finally {
    await relay.close();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});
