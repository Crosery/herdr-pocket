import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { checkReleaseUpdate, platformAssetNameHint } from "../src/lib/bridge.ts";

describe("b32 desktop bridge Atmamis dual-prefix release asset resolution", () => {
  test("platformAssetNameHint emits canonical atmamis-* prefix", () => {
    const hint = platformAssetNameHint("v0.3.46-beta.32");
    assert.match(hint, /^atmamis-0\.3\.46-beta\.32(?:\.tar\.gz|-[a-z0-9-]+\.(?:dmg|exe|AppImage|hap))$/);
  });

  test("checkReleaseUpdate resolves atmamis-only, legacy herdr-pocket-only, and paired transition manifests", async () => {
    const prevFetch = globalThis.fetch;
    const sha = "a".repeat(64);
    try {
      // 1) atmamis-only SHA256SUMS fallback (no RELEASE-MANIFEST.json)
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith("RELEASE-MANIFEST.json")) {
          return new Response("not found", { status: 404 });
        }
        if (url.endsWith("SHA256SUMS")) {
          return new Response(
            `${sha}  atmamis-9.9.1.tar.gz\n${sha}  atmamis-9.9.1-macos-arm64.dmg\n`,
            { status: 200 },
          );
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;

      const r1 = await checkReleaseUpdate({ region: "global", forceRace: true, channel: "stable" });
      assert.equal(r1.latest, "9.9.1");
      assert.equal(r1.hasUpdate, true);
      assert.match(r1.downloadUrl, /\/v9\.9\.1\/atmamis-9\.9\.1/);

      // 2) legacy herdr-pocket-only SHA256SUMS fallback
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith("RELEASE-MANIFEST.json")) {
          return new Response("not found", { status: 404 });
        }
        if (url.endsWith("SHA256SUMS")) {
          return new Response(
            `${sha}  herdr-pocket-9.9.2.tar.gz\n${sha}  herdr-pocket-9.9.2-macos-arm64.dmg\n`,
            { status: 200 },
          );
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;

      const r2 = await checkReleaseUpdate({ region: "global", forceRace: true, channel: "stable" });
      assert.equal(r2.latest, "9.9.2");
      assert.equal(r2.hasUpdate, true);
      assert.match(r2.downloadUrl, /\/v9\.9\.2\/herdr-pocket-9\.9\.2/);

      // 3) paired transition manifest (herdr-pocket-* fileName + atmamisFileName) promotes canonical atmamis-*
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith("RELEASE-MANIFEST.json")) {
          return new Response(
            JSON.stringify({
              schema: 1,
              releaseVersion: "9.9.3",
              updatedAt: "2026-12-31T00:00:00Z",
              channels: {
                bundle: {
                  version: "9.9.3",
                  tag: "v9.9.3",
                  fileName: "herdr-pocket-9.9.3.tar.gz",
                  atmamisFileName: "atmamis-9.9.3.tar.gz",
                  sha256: sha,
                },
                "macos-arm64": {
                  version: "9.9.3",
                  tag: "v9.9.3",
                  fileName: "herdr-pocket-9.9.3-macos-arm64.dmg",
                  atmamisFileName: "atmamis-9.9.3-macos-arm64.dmg",
                  sha256: sha,
                },
              },
            }),
            { status: 200 },
          );
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;

      const r3 = await checkReleaseUpdate({ region: "global", forceRace: true, channel: "stable" });
      assert.equal(r3.latest, "9.9.3");
      assert.equal(r3.hasUpdate, true);
      assert.match(r3.downloadUrl, /\/v9\.9\.3\/atmamis-9\.9\.3/);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });
});
