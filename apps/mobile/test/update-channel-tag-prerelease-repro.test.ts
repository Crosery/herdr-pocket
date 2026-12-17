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

const HOOK_KEY = "__hpMobileUpdateChannelTagPrereleaseHooks";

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

test("CE-10b: selectAndroidReleaseFromGithubList never leaks prerelease GitHub tag_name into stable channel", async () => {
  await ensureMobileHooks();
  const { selectAndroidReleaseFromGithubList } = await import("../src/lib/updateChannel.ts");

  const list = [
    {
      tag_name: "v0.4.0-beta.1",
      prerelease: false,
      assets: [
        {
          name: "herdr-pocket-0.4.0-android-arm64.apk",
          browser_download_url: "https://example.test/0.4.0-beta.apk",
          size: 1024,
        },
      ],
    },
    {
      tag_name: "v0.3.34",
      prerelease: false,
      assets: [
        {
          name: "herdr-pocket-0.3.34-android-arm64.apk",
          browser_download_url: "https://example.test/0.3.34.apk",
          size: 1024,
        },
      ],
    },
  ];

  const stablePick = selectAndroidReleaseFromGithubList(list, "stable");
  assert.equal(stablePick?.version, "0.3.34");
  assert.equal(stablePick?.prerelease, false);

  const betaPick = selectAndroidReleaseFromGithubList(list, "beta");
  assert.equal(betaPick?.version, "0.4.0");
  assert.equal(betaPick?.prerelease, true);
});
