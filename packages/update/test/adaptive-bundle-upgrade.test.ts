import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { brandEnvAliases, releaseAssetNameForChannel } from "@herdr-pocket/protocol";
import { ASSETS, latestRelease, linkTarget, resolveBundleAsset, setLink, sumFor, update } from "../src/index.ts";

// The beta.32 transition bundle can be carried forward by a release that only updates the apps.
const installed = "0.3.46-beta.31";
const bundle = "0.3.46-beta.32";
const release = "0.3.46-beta.33";
const legacy = ASSETS.legacyBundle(bundle);
const canonical = ASSETS.bundle(bundle);
const adaptive = releaseAssetNameForChannel(bundle, "bundle", "preview-build");
const digest = createHash("sha256").update("identical transition bundle").digest("hex");

function manifest(aliases: Record<string, string>) {
  return JSON.stringify({
    schema: 1, releaseVersion: release,
    channels: {
      bundle: { version: bundle, tag: `v${bundle}`, fileName: legacy, sha256: digest, ...aliases },
    },
  });
}

/** Exercise the normal manifest/mirror path, not the custom API shortcut. No request leaves this process. */
function releaseSource(t: TestContext, wire: string, sums?: string) {
  const root = mkdtempSync(join(tmpdir(), "adaptive-update-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const overrides: Record<string, string | undefined> = {
    ATMAMIS_HOME: join(root, "config"), ATMAMIS_STATE: join(root, "state"), ATMAMIS_REPO: "example/release",
  };
  for (const key of brandEnvAliases("API")) overrides[key] = undefined;
  for (const [key, value] of Object.entries(overrides)) {
    const before = process.env[key];
    t.after(() => {
      if (before === undefined) delete process.env[key];
      else process.env[key] = before;
    });
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.endsWith(`/v${release}/${ASSETS.manifest}`)) return new Response(wire);
    if (sums && url.endsWith(`/v${bundle}/${ASSETS.checksums}`)) return new Response(sums);
    throw new Error("unexpected release request");
  });
  return root;
}

test("tagged lookup retains wire and preferred bundle names on the carried tag, not the enclosing release", async t => {
  const wire = manifest({ canonicalFileName: adaptive });
  releaseSource(t, wire);
  const found = await latestRelease({ version: `v${release}` });
  assert.equal(found.version, bundle);
  assert.equal(found.tag, `v${bundle}`);
  assert.equal(found.prerelease, true);
  for (const name of [legacy, adaptive, ASSETS.checksums]) {
    assert.ok(found.assets[name]?.endsWith(`/v${bundle}/${name}`), name);
  }
  assert.ok(found.assets[ASSETS.manifest]?.endsWith(`/v${release}/${ASSETS.manifest}`));
  assert.equal(sumFor(wire, legacy), digest);
  assert.equal(sumFor(wire, adaptive), digest);
  assert.equal(sumFor(wire, canonical), undefined, "never synthesize an unlisted alias");
  assert.deepEqual(resolveBundleAsset(found.assets, found.tag), { name: adaptive, url: found.assets[adaptive] });
});

test("transition aliases cannot borrow a bundle checksum across versions or platforms", async t => {
  const stale = ASSETS.bundle(installed);
  const apk = ASSETS.apk(bundle);
  const wire = manifest({ atmamisFileName: canonical, canonicalFileName: stale, legacyFileName: apk });
  releaseSource(t, wire);
  const found = await latestRelease({ version: release });
  assert.equal(sumFor(wire, canonical), digest);
  assert.equal(sumFor(wire, legacy), digest);
  for (const name of [stale, apk]) {
    assert.equal(sumFor(wire, name), undefined);
    assert.equal(found.assets[name], undefined);
  }
  assert.equal(resolveBundleAsset(found.assets, bundle)?.name, canonical);
});

test("bundle selection prefers current, then adaptive, then legacy even in reverse listing order", () => {
  const tag = ` V${bundle} `;
  const assets = { [ASSETS.bundle(installed)]: "old", [ASSETS.apk(bundle)]: "mobile", [legacy]: "legacy",
    [adaptive]: "adaptive", [canonical]: "current" };
  for (const name of [canonical, adaptive, legacy]) {
    assert.deepEqual(resolveBundleAsset(assets, tag), { name, url: assets[name] });
    assets[name] = "";
  }
  assert.equal(resolveBundleAsset(assets, tag), undefined);
});

test("an adaptive bundle without its own SHA256SUMS entry cannot replace the managed install", async t => {
  const root = releaseSource(t, manifest({ canonicalFileName: adaptive }), `${digest}  ${legacy}\n`);
  const current = `releases/${installed}`;
  mkdirSync(join(root, current), { recursive: true });
  writeFileSync(join(root, current, "package.json"), JSON.stringify({ version: installed }));
  setLink(root, "current", current);
  const downloadBundle = t.mock.fn(async () => { throw new Error("unexpected download"); });
  await assert.rejects(
    update({ layout: { root }, service: "host", version: release, channel: "beta", restart: false, downloadBundle }),
    { message: `${ASSETS.checksums} of v${bundle} has no line for ${adaptive}` },
  );
  assert.equal(downloadBundle.mock.callCount(), 0);
  assert.equal(linkTarget(root, "current"), current);
  assert.equal(linkTarget(root, "previous"), undefined);
  assert.deepEqual(readdirSync(join(root, "releases")), [installed]);
});
