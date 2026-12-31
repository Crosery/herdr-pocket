import assert from "node:assert/strict";
import test from "node:test";

interface ResolveHookResult {
  url: string;
  shortCircuit?: boolean;
}
interface RegisterHooksApi {
  registerHooks: (hooks: {
    resolve: (
      specifier: string,
      context: { parentURL?: string },
      nextResolve: (spec: string, ctx: { parentURL?: string }) => ResolveHookResult,
    ) => ResolveHookResult;
  }) => void;
}

const HOOK_KEY = "__hpMobileB32RebrandUpdateChannelHooks";

async function ensureMobileHooks(): Promise<void> {
  const g = globalThis as Record<string, unknown>;
  if (g[HOOK_KEY]) return;
  g[HOOK_KEY] = true;

  const modSpec = "node:module";
  const { registerHooks } = (await import(modSpec)) as RegisterHooksApi;
  const protoUrl = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;

  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "@herdr-pocket/protocol") {
        return nextResolve(protoUrl, context);
      }
      return nextResolve(specifier, context);
    },
  });
}

await ensureMobileHooks();

const { parseReleaseManifest } = (await import("@herdr-pocket/protocol")) as typeof import("@herdr-pocket/protocol");
const { selectAndroidReleaseFromGithubList, manifestToAndroidRelease } = await import("../src/lib/updateChannel.ts");

test("b32 mobile updateChannel matches carried-forward atmamis-* APK and prefers atmamis-* over legacy herdr-pocket-*", () => {
    const pickedCarried = selectAndroidReleaseFromGithubList(
      [
        {
          tag_name: "v0.3.46-beta.32",
          prerelease: true,
          assets: [
            {
              name: "atmamis-0.3.46-beta.31-android-arm64.apk",
              browser_download_url:
                "https://github.com/Crosery/herdr-pocket/releases/download/v0.3.46-beta.32/atmamis-0.3.46-beta.31-android-arm64.apk",
              size: 1234,
            },
          ],
        },
      ],
      "beta",
    );
    assert.equal(pickedCarried?.fileName, "atmamis-0.3.46-beta.31-android-arm64.apk");
    assert.equal(pickedCarried?.version, "0.3.46-beta.31");

    const pickedPreferred = selectAndroidReleaseFromGithubList(
      [
        {
          tag_name: "v0.3.46-beta.32",
          prerelease: true,
          assets: [
            {
              name: "herdr-pocket-0.3.46-beta.32-android-arm64.apk",
              browser_download_url:
                "https://github.com/Crosery/herdr-pocket/releases/download/v0.3.46-beta.32/herdr-pocket-0.3.46-beta.32-android-arm64.apk",
            },
            {
              name: "atmamis-0.3.46-beta.32-android-arm64.apk",
              browser_download_url:
                "https://github.com/Crosery/herdr-pocket/releases/download/v0.3.46-beta.32/atmamis-0.3.46-beta.32-android-arm64.apk",
            },
          ],
        },
      ],
      "beta",
    );
    assert.equal(pickedPreferred?.fileName, "atmamis-0.3.46-beta.32-android-arm64.apk");
    assert.equal(pickedPreferred?.version, "0.3.46-beta.32");

    const pickedLegacyOnly = selectAndroidReleaseFromGithubList(
      [
        {
          tag_name: "v0.3.45",
          prerelease: false,
          assets: [
            {
              name: "herdr-pocket-0.3.45-android-arm64.apk",
              browser_download_url:
                "https://github.com/Crosery/herdr-pocket/releases/download/v0.3.45/herdr-pocket-0.3.45-android-arm64.apk",
            },
          ],
        },
      ],
      "stable",
    );
    assert.equal(pickedLegacyOnly?.fileName, "herdr-pocket-0.3.45-android-arm64.apk");
    assert.equal(pickedLegacyOnly?.version, "0.3.45");

    const parsedBridge = parseReleaseManifest(
      JSON.stringify({
        schema: 1,
        releaseVersion: "0.3.46-beta.32",
        generatedAt: "2026-01-01T00:00:00Z",
        channels: {
          "android-arm64": {
            version: "0.3.46-beta.32",
            tag: "v0.3.46-beta.32",
            fileName: "herdr-pocket-0.3.46-beta.32-android-arm64.apk",
            atmamisFileName: "atmamis-0.3.46-beta.32-android-arm64.apk",
            sha256: "a".repeat(64),
            size: 51_000_000,
          },
        },
      }),
    );
    const fromBridgeManifest = manifestToAndroidRelease(parsedBridge, "beta");
    assert.equal(fromBridgeManifest?.fileName, "atmamis-0.3.46-beta.32-android-arm64.apk");
    assert.equal(fromBridgeManifest?.version, "0.3.46-beta.32");
    assert.ok(fromBridgeManifest?.url.includes("atmamis-0.3.46-beta.32-android-arm64.apk"));
});
