import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");

test("Manual update checks bypass stale Relay cache with refresh=1 and Relay accepts both refresh=1 & fresh=1", () => {
  const bridgeSrc = readFileSync(path.join(REPO_ROOT, "apps/desktop/src/lib/bridge.ts"), "utf8");
  assert.match(bridgeSrc, /if\s*\(forceRefresh\)\s*params\.set\("refresh",\s*"1"\)/);
  assert.match(bridgeSrc, /fetchRelayLatest\(optObj\?\.relayServer,\s*updateChannel,\s*3500,\s*forceRace\)/);

  const releasesSrc = readFileSync(path.join(REPO_ROOT, "apps/relay/src/releases.ts"), "utf8");
  assert.match(releasesSrc, /searchParams\.get\("refresh"\)\s*===\s*"1"/);
  assert.match(releasesSrc, /searchParams\.get\("fresh"\)\s*===\s*"1"/);
});

test("ToolVersions provides full-suite zero-lag update ('全家桶全部更新'), stale auto-recheck, and immediate force-update on deferred hosts", () => {
  const tvSrc = readFileSync(path.join(REPO_ROOT, "apps/desktop/src/views/settings/ToolVersions.tsx"), "utf8");
  assert.match(tvSrc, /HOST_TOOLS_STALE_REFRESH_MS/, "Opening updates pane must auto-recheck stale host inventories");
  assert.match(tvSrc, /data-testid="suite-update-all-btn"/, "Must provide '全家桶全部更新' button");
  assert.match(tvSrc, /全家桶全部更新/);
  assert.match(tvSrc, /data-testid=\{`host-force-update-btn-\$\{host\.id\}`\}/, "Deferred hosts must expose immediate force-update button");
  assert.match(tvSrc, /立即强制更新/);
  // Must preserve existing protected fleet button testids
  assert.match(tvSrc, /data-testid="fleet-update-all-btn"/);
  assert.match(tvSrc, /data-testid=\{`host-batch-update-btn-\$\{host\.id\}`\}/);
});
