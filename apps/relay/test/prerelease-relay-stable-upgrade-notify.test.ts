import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildReleaseManifest } from "@herdr-pocket/protocol";
import { ReleaseCache } from "../src/releases.ts";

const dirs: string[] = [];

after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

test("prerelease Relay (0.3.12-beta.1) ignores older stable 0.3.11 for onNewRelease, then notifies when newer stable 0.3.12 ships", async () => {
  let activeStable = "0.3.11";
  const upstream = createServer((req, res) => {
    const u = req.url ?? "";
    if (u === "/latest/RELEASE-MANIFEST.json" || u === `/v${activeStable}/RELEASE-MANIFEST.json`) {
      const manifest = JSON.stringify(
        buildReleaseManifest({
          releaseVersion: activeStable,
          sums: { [`herdr-pocket-${activeStable}.tar.gz`]: "a".repeat(64) },
        }),
      );
      res.writeHead(200, { "Content-Type": "application/json" }).end(manifest);
      return;
    }
    res.writeHead(404).end();
  });
  const port = await new Promise<number>((resolvePort) =>
    upstream.listen(0, "127.0.0.1", () => resolvePort((upstream.address() as { port: number }).port)),
  );

  const notified: string[] = [];
  const cache = new ReleaseCache({
    dbPath: join(tempDir("pocket-pre-relay-"), "relay.db"),
    serverVersion: "0.3.12-beta.1",
    upstreamBases: [`http://127.0.0.1:${port}`],
    pollIntervalMs: 0,
    autoSyncUiBundles: false,
    onNewRelease: (ver) => notified.push(ver),
    log: () => {},
  });

  try {
    // Older stable 0.3.11 is lower than running 0.3.12-beta.1 -> must record stable latest without spurious notify.
    const snapOld = await cache.checkLatestRelease(true, "stable");
    assert.equal(snapOld.latest, "0.3.11");
    assert.deepEqual(notified, []);

    // Newer stable 0.3.12 arrives -> must fire onNewRelease immediately even though Relay started on a prerelease.
    activeStable = "0.3.12";
    const snapNew = await cache.checkLatestRelease(true, "stable");
    assert.equal(snapNew.latest, "0.3.12");
    assert.deepEqual(notified, ["0.3.12"]);
  } finally {
    cache.close();
    await new Promise<void>((resolveClose) => upstream.close(() => resolveClose()));
  }
});

test("release.yml skips WiX MSI target on Windows prerelease versions (non-numeric -beta.N)", () => {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  const workflow = readFileSync(join(repoRoot, ".github/workflows/release.yml"), "utf8");
  assert.match(
    workflow,
    /if \[ "\$\{\{ runner\.os \}\}" = "Windows" \] && \[\[ "\$VERSION" == \*-\* \]\]; then[\s\S]*?bundles="nsis"/,
    "Windows prerelease Tauri builds must use NSIS only because WiX MSI rejects non-numeric prerelease identifiers",
  );
  assert.match(
    workflow,
    /if \(Test-Path "\$base\/msi"\)/,
    "Collect Windows packages must guard MSI copy when MSI is skipped on prerelease builds",
  );
});
