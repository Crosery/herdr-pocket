# Recorded Bugs: Co-Upgrade & Release-Channel Coupling

Executable reproduction suite: [`tests/bugs/upgrade-coupling-bugs.test.ts`](./upgrade-coupling-bugs.test.ts)

Run command (every recorded bug is expected to fail against unmodified `src/` until fixed):

```sh
node --test tests/bugs/upgrade-coupling-bugs.test.ts
```

## Summary

| Bug ID | Severity | Location | Summary |
| --- | --- | --- | --- |
| `BUG-UPG-01` | High | `apps/hostd/src/host.ts:1220-1246`, `apps/hostd/src/upstream.ts:160-198` | `hostd` ignores Relay `welcome.latestRelease` and `release_update` frames and never populates `tools.latest.hostd` |
| `BUG-UPG-02` | High | `apps/hostd/src/host.ts:176-186,1220-1246`, `apps/hostd/src/cli.ts:393-396` | Managed `hostd` has no deduplicated co-upgrade policy reacting to Relay release announcements while skipping git checkouts |
| `BUG-UPG-03` | High | `apps/hostd/src/cli.ts:126-127,540-595` | `herdr-pocket update` cannot remotely upgrade online hosts over Relay RPC (`--host <name\|id>` / `--all-hosts`) without SSH |
| `BUG-UPG-04a` | High | `apps/desktop/src/lib/relay.ts:809-852`, `apps/desktop/src/lib/hostUpgrade.ts:258-364` | Desktop App does not co-upgrade its co-located online `hostd` when `appVersion > localHost.version` |
| `BUG-UPG-04b` | High | `apps/desktop/src/views/settings/ToolVersions.tsx:143-196`, `apps/desktop/src/lib/hostUpgrade.ts` | Batch `ToolVersions` updates containing tools + `"hostd"` bypass `hostUpgradeStore` restart/version tracking |
| `BUG-UPG-05` | High | `apps/mobile/src/components/HostToolsSheet.tsx:192-198` | Mobile `HostToolsSheet` lacks relay/app fallback for `hostd` detection and omits `"hostd"` from batch `updateTargets` |
| `BUG-UPG-06` | High | `apps/relay/src/releases.ts:208-218,466-473` | `ReleaseCache` UI hot-sync hardcodes `releaseVersion` tarball instead of resolving carried-forward `channels.bundle`, causing 404 skips and retry loops |
| `BUG-UPG-07a` | Medium | `scripts/detect-release-channels.mjs:114-123` | `groupMatchesPath("harmony", ...)` misses `apps/desktop/public/**` assets and `apps/desktop/pnpm-lock.yaml` |
| `BUG-UPG-07b` | Medium | `scripts/detect-release-channels.mjs:160-183` | `detectReleaseChannels` compares multi-channel groups against `tags[0]` only, missing lagging targets in `prevManifest.channels` |

---

## Detailed Records

### BUG-UPG-01 (High)
- **Location**: `apps/hostd/src/host.ts:1220-1246`, `apps/hostd/src/upstream.ts:160-198`
- **Test**: `BUG-UPG-01: hostd propagates welcome.latestRelease and release_update into tools.latest.hostd`
- **Expected**: When Relay sends `welcome { serverVersion, latestRelease }` and later `{ type: "release_update", version, ts }`, `Host` records the latest release in `tools().latest.hostd` and exposes it through `host.info` RPC.
- **Actual**: `Host.connect()` ignores `welcome.latestRelease` / `welcome.serverVersion`, has no handler for `release_update`, and `checkUpstream()` only checks `hc`, `app`, `herdr`, and `uniflo`, leaving `tools.latest.hostd` `undefined`.
- **Root Cause**: Missing `welcome.latestRelease` and `release_update` handling in `apps/hostd/src/host.ts`.

### BUG-UPG-02 (High)
- **Location**: `apps/hostd/src/host.ts:176-186,375-401,1220-1246`
- **Test**: `BUG-UPG-02: hostd managed co-upgrade triggers self-update once per target version and safely skips git checkouts`
- **Expected**: On a managed (non-git-checkout) install with co-upgrade enabled (`HostOptions`: `autoUpgrade?: boolean`, `isManagedInstall?: () => boolean`, `updateHostd?: ToolUpdateDeps["updateHostd"]`), receiving a newer `welcome.latestRelease` or `release_update` triggers the `hostd` self-update hook once per target version (deduplicating repeated notices for the same version), while git-checkout hosts (`isManagedInstall() === false`) skip self-update cleanly without error loops and still update `tools.latest.hostd`.
- **Actual**: `Host` never initiates managed self-update upon receiving Relay release updates.
- **Root Cause**: `Host` lacks an optional managed co-upgrade policy wired to Relay release announcements and `ToolUpdateManager`.

### BUG-UPG-03 (High)
- **Location**: `apps/hostd/src/cli.ts:126-127,540-595`
- **Test**: `BUG-UPG-03: herdr-pocket update --host and --all-hosts upgrade online outdated hosts over Relay RPC without SSH`
- **Expected**: `herdr-pocket update --host <name|id>` and `herdr-pocket update --all-hosts` connect over the Relay control/WS path (zero SSH) and send `tools.update({ targets: ["hostd"] })` RPC to targeted online outdated host(s), skipping offline hosts, viewers, and already up-to-date hosts.
- **Actual**: `cli.ts` forwards all `update` args directly to `packages/update`'s `updateCommand()`, which rejects `--host` and `--all-hosts` with `ERR_PARSE_ARGS_UNKNOWN_OPTION` and exits non-zero.
- **Root Cause**: No Relay-RPC remote host upgrade branch in `apps/hostd/src/cli.ts`.

### BUG-UPG-04a (High)
- **Location**: `apps/desktop/src/lib/relay.ts:809-852`, `apps/desktop/src/lib/hostUpgrade.ts:258-364`
- **Test**: `BUG-UPG-04a: Desktop co-located hostd co-upgrade triggers once per (hostId, targetVersion) and skips offline/up-to-date hosts`
- **Expected**: When Desktop (`appVersion()`) connects to the Relay and observes its co-located `localHostIdStore` host online with `host.version < appVersion()`, Desktop initiates `tools.update({ targets: ["hostd"] })` via `hostUpgradeStore` once per `(hostId, targetVersion)`, ignores unrelated remote hosts, skips offline or already up-to-date co-located hosts, and allows a new upgrade once `appVersion()` advances further.
- **Actual**: Desktop never initiates a co-located `hostd` upgrade when `snapshot` or `device` updates show an outdated local host.
- **Root Cause**: No co-located host version reconciliation hooks Desktop's `localHostIdStore` + `appVersion()` to `startHostdUpgrade`.

### BUG-UPG-04b (High)
- **Location**: `apps/desktop/src/views/settings/ToolVersions.tsx:143-196`, `apps/desktop/src/lib/hostUpgrade.ts`
- **Test**: `BUG-UPG-04b: Desktop batch ToolVersions update containing tools + hostd routes hostd through hostUpgradeStore`
- **Expected**: `apps/desktop/src/lib/hostUpgrade.ts` exports `dispatchHostToolUpdate(...)` (invoked by `ToolVersions.tsx` instead of `targets.length === 1 && targets[0] === "hostd"`), executing non-`hostd` tool targets first and then routing `"hostd"` through `startHostdUpgrade` / `hostUpgradeStore` restart and version-convergence tracking.
- **Actual**: `ToolVersions.tsx:145` only routes to `startHostdUpgrade` when `targets.length === 1 && targets[0] === "hostd"`. Multi-target batches like `["app", "hostd"]` bypass `hostUpgradeStore`, poll `tools.updateStatus` across the daemon restart, hit 5 errors, and drop tracking.
- **Root Cause**: Single-target-only guard in `ToolVersions.tsx:145` without a shared batch dispatcher.

### BUG-UPG-05 (High)
- **Location**: `apps/mobile/src/components/HostToolsSheet.tsx:192-198`, `apps/mobile/src/lib/hostTools.ts`
- **Test**: `BUG-UPG-05: Mobile HostToolsSheet detects outdated hostd (with relay/app fallback) and includes hostd in batch updateTargets`
- **Expected**: Pure helper `computeHostToolUpdates({ tools, hostVersion, fallbackVersion })` in `apps/mobile/src/lib/hostTools.ts` (consumed by `HostToolsSheet.tsx`) resolves the newest target version from `tools?.latest?.hostd` and `fallbackVersion`, computes `hostdUpdatable`, and appends `"hostd"` last in batch `updateTargets` when outdated (matching Desktop parity).
- **Actual**: `HostToolsSheet.tsx:193-195` only reads `tools?.latest?.hostd` with no fallback and omits `"hostd"` completely from `updateTargets`.
- **Root Cause**: Inline tool calculation omitted both the fallback target version and `"hostd"` batch inclusion.

### BUG-UPG-06 (High)
- **Location**: `apps/relay/src/releases.ts:208-218,466-473`
- **Test**: `BUG-UPG-06: ReleaseCache hot-syncs carried-forward bundle channel and never retries 404 releaseVersion tarball`
- **Expected**: When `RELEASE-MANIFEST.json` for `v99.4.0` carries forward `channels.bundle` from `v99.3.0/herdr-pocket-99.3.0.tar.gz`, `ReleaseCache.checkLatestRelease(true)` resolves `channels.bundle`, hot-syncs `web/dist` and `admin/dist` to `99.3.0`, and never requests the nonexistent `v99.4.0/herdr-pocket-99.4.0.tar.gz` on initial or subsequent polls.
- **Actual**: `checkLatestRelease()` compares `best` (`99.4.0`) against `activeUiVer` and calls `syncUiBundleForVersion("99.4.0")`, which hardcodes `v99.4.0/herdr-pocket-99.4.0.tar.gz`, fails with HTTP 404, leaves `activeUiVersion()` stale at `99.1.0`, and retries the 404 tarball on every poll.
- **Root Cause**: `ReleaseCache` uses `manifest.releaseVersion` instead of `resolveChannelFromManifest(manifest, "bundle")` when selecting the UI bundle tag, filename, and target version.

### BUG-UPG-07a (Medium)
- **Location**: `scripts/detect-release-channels.mjs:114-123`
- **Test**: `BUG-UPG-07a: detect-release-channels.mjs matches desktop public assets and lockfile for harmony builds`
- **Expected**: `groupMatchesPath("harmony", "apps/desktop/public/assets/mascot/hello.webp")` and `groupMatchesPath("harmony", "apps/desktop/pnpm-lock.yaml")` both return `true`.
- **Actual**: Both return `false`, allowing asset-only or dependency-only changes in `apps/desktop` to skip rebuilding the HarmonyOS web bundle.
- **Root Cause**: The `harmony` case in `groupMatchesPath` omits `apps/desktop/public/` and `apps/desktop/pnpm-lock.yaml`.

### BUG-UPG-07b (Medium)
- **Location**: `scripts/detect-release-channels.mjs:160-183`
- **Test**: `BUG-UPG-07b: detect-release-channels.mjs rebuilds multi-channel group when target tags lag behind tags[0]`
- **Expected**: When a multi-channel group (`desktop`) has mismatched tags in `prevManifest.channels` (e.g. `macos-arm64` at `v0.2.76` while `windows-x64-setup` lags at `v0.2.74`), `detectReleaseChannels` detects the lagging target and returns `desktop: true`.
- **Actual**: Returns `desktop: false` because line 167 sets `const baseTag = tags[0]` (`v0.2.76`) and diffs `v0.2.76..v0.2.76` (empty diff), completely ignoring `windows-x64-setup` at `v0.2.74`.
- **Root Cause**: `detectReleaseChannels` inspects only `tags[0]` instead of checking every channel tag (or triggering rebuild when channel tags diverge).
