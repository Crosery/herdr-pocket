#!/usr/bin/env node
/**
 * Builds `dist/RELEASE-MANIFEST.json` by combining newly built artifacts in `--dist`
 * with unchanged channel entries carried forward from `--prev`.
 * Usage: node scripts/build-release-manifest.mjs --version 0.2.24 --dist dist [--prev prev-manifest.json] [--out dist/RELEASE-MANIFEST.json]
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";

const BRAND_SLUG = "[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?";
const SEMVER = "\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?";
const RULES = [
  [new RegExp(`^${BRAND_SLUG}-(${SEMVER})-android-arm64\\.apk$`), "android-arm64"],
  [new RegExp(`^${BRAND_SLUG}-(${SEMVER})-ios-arm64\\.ipa$`), "ios-arm64"],
  [new RegExp(`^${BRAND_SLUG}-(${SEMVER})-harmonyos-arm64\\.hap$`), "harmonyos-arm64"],
  [new RegExp(`^${BRAND_SLUG}-(${SEMVER})-macos-arm64\\.dmg$`), "macos-arm64"],
  [new RegExp(`^${BRAND_SLUG}-(${SEMVER})-macos-x64\\.dmg$`), "macos-x64"],
  [new RegExp(`^${BRAND_SLUG}-(${SEMVER})-windows-x64-setup\\.exe$`), "windows-x64-setup"],
  [new RegExp(`^${BRAND_SLUG}-(${SEMVER})-windows-x64\\.msi$`), "windows-x64-msi"],
  [new RegExp(`^${BRAND_SLUG}-(${SEMVER})-linux-x64\\.AppImage$`), "linux-x64-appimage"],
  [new RegExp(`^${BRAND_SLUG}-(${SEMVER})-linux-x64\\.deb$`), "linux-x64-deb"],
  [new RegExp(`^${BRAND_SLUG}-(${SEMVER})\\.tar\\.gz$`), "bundle"],
];

function channelOf(name) {
  for (const [re, channel] of RULES) {
    const m = re.exec(name);
    if (m?.[1]) return { channel, version: m[1] };
  }
  return null;
}

const { values } = parseArgs({
  options: {
    version: { type: "string" },
    dist: { type: "string", default: "dist" },
    prev: { type: "string", default: "" },
    "prev-sums": { type: "string", default: "" },
    out: { type: "string", default: "" },
  },
});

const releaseVersion = (values.version ?? "").replace(/^v/i, "").trim();
if (!releaseVersion) {
  console.error("missing --version");
  process.exit(1);
}

const channels = {};
const nowIso = new Date().toISOString();

if (values.prev && existsSync(values.prev)) {
  try {
    const prev = JSON.parse(readFileSync(values.prev, "utf8"));
    if (prev && prev.schema === 1 && prev.channels && typeof prev.channels === "object") {
      Object.assign(channels, prev.channels);
    }
  } catch {
    // ignore corrupt previous manifest
  }
} else if (values["prev-sums"] && existsSync(values["prev-sums"])) {
  // Bootstrap manifest cleanly from a prior release's SHA256SUMS (e.g. v0.2.23).
  const lines = readFileSync(values["prev-sums"], "utf8").split(/\r?\n/);
  for (const line of lines) {
    const m = /^([0-9a-f]{64})\s+\*?(.+?)\s*$/i.exec(line.trim());
    if (!m) continue;
    const fileName = basename(m[2]);
    const info = channelOf(fileName);
    if (!info) continue;
    channels[info.channel] = {
      version: info.version,
      tag: `v${info.version}`,
      fileName,
      sha256: m[1].toLowerCase(),
      updatedAt: nowIso,
    };
  }
}

if (values.dist && existsSync(values.dist)) {
  const byChannel = new Map();
  for (const entry of readdirSync(values.dist).sort()) {
    const info = channelOf(entry);
    if (!info) continue;
    const full = join(values.dist, entry);
    const st = statSync(full);
    if (!st.isFile() || st.size === 0) continue;
    const sha256 = createHash("sha256").update(readFileSync(full)).digest("hex");
    const list = byChannel.get(info.channel) ?? [];
    list.push({ entry, version: info.version, sha256, size: st.size });
    byChannel.set(info.channel, list);
  }
  for (const [channel, items] of byChannel.entries()) {
    const canonical =
      items.find((i) => i.entry.startsWith("atmamis-")) ??
      items.find((i) => !i.entry.startsWith("herdr-pocket-"));
    const legacy = items.find(
      (i) =>
        i.entry.startsWith("herdr-pocket-") &&
        (!canonical || (i.version === canonical.version && i.sha256 === canonical.sha256)),
    );
    const primary = canonical ?? legacy ?? items[0];
    if (!primary) continue;
    const prevEntry = channels[channel];
    const isCarried =
      Boolean(prevEntry) &&
      prevEntry.version === primary.version &&
      prevEntry.sha256 === primary.sha256;
    // When both a modern brand asset (e.g. `atmamis-*`) and a byte-identical legacy alias
    // `herdr-pocket-*` exist in dist/, keep `fileName` as `herdr-pocket-*` so shipped
    // <= v0.3.46-beta.31 clients parse all channels, and attach `canonicalFileName` / `atmamisFileName`.
    const pairedTransition = Boolean(canonical && legacy && canonical.sha256 === legacy.sha256 && canonical.version === legacy.version);
    channels[channel] = {
      version: primary.version,
      tag: isCarried ? (prevEntry.tag || `v${primary.version}`) : `v${primary.version}`,
      fileName: pairedTransition ? legacy.entry : primary.entry,
      ...(pairedTransition ? { canonicalFileName: canonical.entry } : {}),
      ...(pairedTransition && canonical.entry.startsWith("atmamis-") ? { atmamisFileName: canonical.entry } : {}),
      sha256: primary.sha256,
      size: primary.size,
      updatedAt: isCarried ? (prevEntry.updatedAt || nowIso) : nowIso,
    };
  }
}

// On prerelease versions (e.g. 0.3.46-beta.1), WiX MSI is not built; if windows-x64-setup
// is present for this prerelease and no windows-x64-msi exists in dist, omit stale carried MSI.
if (
  releaseVersion.includes("-") &&
  channels["windows-x64-setup"]?.version === releaseVersion &&
  channels["windows-x64-msi"] &&
  channels["windows-x64-msi"].version !== releaseVersion
) {
  const msiInDist =
    values.dist &&
    existsSync(values.dist) &&
    readdirSync(values.dist).some((entry) => channelOf(entry)?.channel === "windows-x64-msi");
  if (!msiInDist) {
    delete channels["windows-x64-msi"];
  }
}

const outPath = values.out || join(values.dist, "RELEASE-MANIFEST.json");
const manifest = {
  schema: 1,
  releaseVersion,
  updatedAt: nowIso,
  channels,
};
writeFileSync(outPath, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`wrote ${outPath} (${Object.keys(channels).length} channels, release ${releaseVersion})`);
