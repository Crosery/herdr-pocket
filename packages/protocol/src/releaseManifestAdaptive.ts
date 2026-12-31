import { ASSET_LEGACY_PREFIX, ASSET_PREFIX, RELEASE_CHANNEL_ASSET_SUFFIXES } from "./brand.ts";

export type ReleaseChannelId =
  | "android-arm64" | "ios-arm64" | "harmonyos-arm64" | "macos-arm64" | "macos-x64"
  | "windows-x64-setup" | "windows-x64-msi" | "linux-x64-appimage" | "linux-x64-deb" | "bundle";

export interface ReleaseChannelEntry {
  version: string;
  tag: string;
  /** Wire-compatible filename (keeps `herdr-pocket-*` when paired with a legacy alias so <= beta.31 parses it). */
  fileName: string;
  canonicalFileName?: string;
  atmamisFileName?: string;
  legacyFileName?: string;
  sha256: string;
  size?: number;
  updatedAt?: string;
}

export interface ReleaseManifest {
  schema: 1;
  releaseVersion: string;
  updatedAt: string;
  channels: Partial<Record<ReleaseChannelId, ReleaseChannelEntry>>;
}

export interface ParsedAdaptiveReleaseAsset {
  brandSlug: string;
  version: string;
  channel: ReleaseChannelId;
  suffix: string;
  fileName: string;
}

/** Safe lowercase brand slug: 1-40 ASCII `[a-z0-9-]`, starting and ending with `[a-z0-9]`. */
export const ADAPTIVE_BRAND_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
const STRICT_SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const HEX64_RE = /^[0-9a-f]{64}$/i;
const UNSAFE_ASSET_CHARS_RE = /[\x00-\x1f\x7f\s\\/?#%]/;
const CHANNEL_SUFFIXES = Object.entries(RELEASE_CHANNEL_ASSET_SUFFIXES) as Array<[ReleaseChannelId, string]>;
const VALID_CHANNEL_IDS = new Set<ReleaseChannelId>(CHANNEL_SUFFIXES.map(([id]) => id));
const brandSlugRank = (slug: string): number => (slug === ASSET_PREFIX ? 0 : slug === ASSET_LEGACY_PREFIX ? 2 : 1);

function compareSemverLocal(a: string, b: string): number {
  const split = (v: string) => {
    const d = v.indexOf("-");
    return { core: (d >= 0 ? v.slice(0, d) : v).split(".").map(Number), pre: d >= 0 ? v.slice(d + 1).split(".") : [] };
  };
  const pa = split(a), pb = split(b);
  for (let i = 0; i < 3; i++) if ((pa.core[i] ?? 0) !== (pb.core[i] ?? 0)) return (pa.core[i] ?? 0) - (pb.core[i] ?? 0);
  if (!pa.pre.length || !pb.pre.length) return pa.pre.length === pb.pre.length ? 0 : pa.pre.length ? -1 : 1;
  for (let i = 0; i < Math.max(pa.pre.length, pb.pre.length); i++) {
    const ai = pa.pre[i], bi = pb.pre[i];
    if (ai === bi) continue;
    if (ai === undefined || bi === undefined) return ai === undefined ? -1 : 1;
    const aNum = /^\d+$/.test(ai), bNum = /^\d+$/.test(bi);
    if (aNum && bNum) return Number(ai) - Number(bi);
    return aNum !== bNum ? (aNum ? -1 : 1) : (ai < bi ? -1 : 1);
  }
  return 0;
}

/** Adaptively parses `<brand-slug>-<semver><known-platform-suffix>` without hardcoding a single brand prefix. */
export function parseAdaptiveReleaseAssetName(rawFileName: string, opts?: { allowPathPrefix?: boolean }): ParsedAdaptiveReleaseAsset | null {
  if (typeof rawFileName !== "string") return null;
  const trimmed = rawFileName.trim();
  if (!trimmed || trimmed.includes("..") || trimmed.includes("\\") || /[\x00-\x1f\x7f\s?#%]/.test(trimmed)) return null;
  const fileName = opts?.allowPathPrefix ? (trimmed.split("/").pop() ?? "") : trimmed;
  if (!fileName || UNSAFE_ASSET_CHARS_RE.test(fileName) || fileName.includes("..")) return null;
  for (const [channel, suffix] of CHANNEL_SUFFIXES) {
    if (!fileName.endsWith(suffix)) continue;
    const stem = fileName.slice(0, fileName.length - suffix.length);
    for (let idx = stem.indexOf("-"); idx > 0; idx = stem.indexOf("-", idx + 1)) {
      const brandSlug = stem.slice(0, idx), version = stem.slice(idx + 1);
      if (ADAPTIVE_BRAND_SLUG_RE.test(brandSlug) && STRICT_SEMVER_RE.test(version)) return { brandSlug, version, channel, suffix, fileName };
    }
  }
  return null;
}

export const isValidAdaptiveReleaseAssetName = (fileName: string): boolean =>
  parseAdaptiveReleaseAssetName(fileName, { allowPathPrefix: false }) !== null;

export function channelFromAssetName(fileName: string): { channel: ReleaseChannelId; version: string } | null {
  const parsed = parseAdaptiveReleaseAssetName(fileName, { allowPathPrefix: true });
  return parsed ? { channel: parsed.channel, version: parsed.version } : null;
}

/** Picks the preferred canonical filename for modern adaptive clients (`canonicalFileName ?? atmamisFileName ?? fileName`). */
export function resolvePreferredAssetFileName(entry: Pick<ReleaseChannelEntry, "fileName" | "canonicalFileName" | "atmamisFileName">): string {
  for (const cand of [entry.canonicalFileName, entry.atmamisFileName, entry.fileName]) {
    if (typeof cand === "string" && cand.trim() && isValidAdaptiveReleaseAssetName(cand)) return cand.trim();
  }
  return entry.fileName;
}

/** Returns deduplicated asset filename candidates in preferred download order (canonical first, legacy fallback after). */
export function resolveAssetFileNameCandidates(entry: Pick<ReleaseChannelEntry, "fileName" | "canonicalFileName" | "atmamisFileName" | "legacyFileName">): string[] {
  const out: string[] = [];
  for (const cand of [entry.canonicalFileName, entry.atmamisFileName, entry.fileName, entry.legacyFileName]) {
    const trimmed = typeof cand === "string" ? cand.trim() : "";
    if (trimmed && isValidAdaptiveReleaseAssetName(trimmed) && !out.includes(trimmed)) out.push(trimmed);
  }
  return out.length ? out : [entry.fileName];
}

function collectRankedSameChannel(parsed: ParsedAdaptiveReleaseAsset, names: Iterable<string>): string[] {
  const matches: Array<{ name: string; rank: number }> = [];
  const seen = new Set<string>([parsed.fileName]);
  for (const cand of names) {
    if (seen.has(cand)) continue;
    const info = parseAdaptiveReleaseAssetName(cand, { allowPathPrefix: false });
    if (info && info.channel === parsed.channel && info.version === parsed.version) {
      seen.add(cand);
      matches.push({ name: info.fileName, rank: brandSlugRank(info.brandSlug) });
    }
  }
  return matches.sort((a, b) => a.rank - b.rank || a.name.localeCompare(b.name)).map((m) => m.name);
}

/** Generates ordered same-`(channel, version)` brand alias candidates for 404 download fallback. */
export function releaseAssetBrandAliases(fileName: string, knownAliases?: readonly string[]): string[] {
  const parsed = parseAdaptiveReleaseAssetName(fileName, { allowPathPrefix: false });
  if (!parsed) return [];
  const defaults = [ASSET_PREFIX, ASSET_LEGACY_PREFIX].filter((p) => p !== parsed.brandSlug).map((p) => `${p}-${parsed.version}${parsed.suffix}`);
  return collectRankedSameChannel(parsed, [...(knownAliases ?? []), ...defaults]);
}

/** Finds all verified same-`(channel, version)` fallback asset names present in a parsed `SHA256SUMS` map. */
export function findFallbackAssetsInSums(sums: Record<string, string>, requestedAsset: string): string[] {
  const parsed = parseAdaptiveReleaseAssetName(requestedAsset, { allowPathPrefix: false });
  if (!parsed) return [];
  return collectRankedSameChannel(parsed, Object.entries(sums).filter(([, sha]) => HEX64_RE.test(sha.trim())).map(([n]) => n));
}

function validateChannelAlias(raw: unknown, channel: ReleaseChannelId, version: string): string | undefined {
  const parsed = typeof raw === "string" ? parseAdaptiveReleaseAssetName(raw.trim(), { allowPathPrefix: false }) : null;
  return parsed && parsed.channel === channel && parsed.version === version ? parsed.fileName : undefined;
}

/** Validates and parses `RELEASE-MANIFEST.json` without mutating wire `fileName` in place. */
export function parseReleaseManifest(raw: string): ReleaseManifest | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(trimmed); } catch { return null; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  const releaseVersion = typeof obj.releaseVersion === "string" ? obj.releaseVersion.trim().replace(/^v/i, "") : "";
  if (obj.schema !== 1 || !STRICT_SEMVER_RE.test(releaseVersion) || !obj.channels || typeof obj.channels !== "object" || Array.isArray(obj.channels)) return null;
  const channels: Partial<Record<ReleaseChannelId, ReleaseChannelEntry>> = {};
  for (const [key, val] of Object.entries(obj.channels as Record<string, unknown>)) {
    if (!VALID_CHANNEL_IDS.has(key as ReleaseChannelId) || !val || typeof val !== "object" || Array.isArray(val)) continue;
    const channel = key as ReleaseChannelId, item = val as Record<string, unknown>;
    const version = typeof item.version === "string" ? item.version.trim().replace(/^v/i, "") : "";
    const fileName = typeof item.fileName === "string" ? item.fileName.trim() : "";
    const sha256 = typeof item.sha256 === "string" ? item.sha256.trim().toLowerCase() : "";
    const parsedFile = parseAdaptiveReleaseAssetName(fileName, { allowPathPrefix: false });
    if (!STRICT_SEMVER_RE.test(version) || !HEX64_RE.test(sha256) || !parsedFile || parsedFile.channel !== channel) continue;
    const atmamisFileName = validateChannelAlias(item.atmamisFileName, channel, version);
    const canonicalFileName = validateChannelAlias(item.canonicalFileName, channel, version) ?? atmamisFileName;
    const legacyFileName = validateChannelAlias(item.legacyFileName, channel, version)
      ?? (parsedFile.brandSlug === ASSET_LEGACY_PREFIX && canonicalFileName && canonicalFileName !== fileName ? fileName : undefined);
    const size = typeof item.size === "number" && Number.isFinite(item.size) && item.size > 0 ? item.size : undefined;
    const itemUpdated = typeof item.updatedAt === "string" && item.updatedAt ? item.updatedAt : undefined;
    channels[channel] = {
      version, tag: typeof item.tag === "string" && item.tag.trim() ? item.tag.trim() : `v${version}`, fileName, sha256,
      ...(canonicalFileName ? { canonicalFileName } : {}), ...(atmamisFileName ? { atmamisFileName } : {}),
      ...(legacyFileName ? { legacyFileName } : {}), ...(size !== undefined ? { size } : {}), ...(itemUpdated ? { updatedAt: itemUpdated } : {}),
    };
  }
  return { schema: 1, releaseVersion, updatedAt: typeof obj.updatedAt === "string" ? obj.updatedAt : "", channels };
}

/** Ensures wire `fileName` stays `herdr-pocket-*` whenever a legacy alias exists while exposing canonical aliases. */
export function serializeReleaseManifestForWire(manifest: ReleaseManifest): ReleaseManifest {
  const channels: Partial<Record<ReleaseChannelId, ReleaseChannelEntry>> = {};
  const legacyPrefix = `${ASSET_LEGACY_PREFIX}-`;
  for (const [key, entry] of Object.entries(manifest.channels)) {
    if (!entry) continue;
    const channel = key as ReleaseChannelId;
    const legacy = [entry.legacyFileName, entry.fileName].find((n): n is string => Boolean(n && n.startsWith(legacyPrefix) && isValidAdaptiveReleaseAssetName(n)));
    const preferred = resolvePreferredAssetFileName(entry);
    const base = { version: entry.version, tag: entry.tag, sha256: entry.sha256, ...(entry.size !== undefined ? { size: entry.size } : {}), ...(entry.updatedAt ? { updatedAt: entry.updatedAt } : {}) };
    if (legacy) {
      const hasNewer = preferred !== legacy;
      const atmamisAlias = (entry.atmamisFileName?.startsWith(`${ASSET_PREFIX}-`) ? entry.atmamisFileName : undefined) ?? (hasNewer && preferred.startsWith(`${ASSET_PREFIX}-`) ? preferred : undefined);
      channels[channel] = { ...base, fileName: legacy, ...(hasNewer ? { canonicalFileName: preferred } : {}), ...(atmamisAlias ? { atmamisFileName: atmamisAlias } : {}) };
    } else {
      channels[channel] = {
        ...base, fileName: entry.fileName,
        ...(entry.canonicalFileName && entry.canonicalFileName !== entry.fileName ? { canonicalFileName: entry.canonicalFileName } : {}),
        ...(entry.atmamisFileName && entry.atmamisFileName !== entry.fileName ? { atmamisFileName: entry.atmamisFileName } : {}),
      };
    }
  }
  return { schema: 1, releaseVersion: manifest.releaseVersion, updatedAt: manifest.updatedAt, channels };
}

export const resolveChannelFromManifest = (manifest: ReleaseManifest | null | undefined, channel: ReleaseChannelId): ReleaseChannelEntry | null =>
  manifest?.channels && Object.hasOwn(manifest.channels, channel) ? manifest.channels[channel] ?? null : null;

/** Builds a merged `ReleaseManifest`, keeping wire `fileName` as `herdr-pocket-*` when paired with a byte-identical modern asset. */
export function buildReleaseManifest(params: {
  releaseVersion: string; sums: Record<string, string>; sizes?: Record<string, number>; previous?: ReleaseManifest | null; updatedAt?: string;
}): ReleaseManifest {
  const cleanRelease = params.releaseVersion.trim().replace(/^v/i, ""), nowIso = params.updatedAt ?? new Date().toISOString();
  const channels: Partial<Record<ReleaseChannelId, ReleaseChannelEntry>> = {};
  for (const [k, v] of Object.entries(params.previous?.channels ?? {})) if (v) channels[k as ReleaseChannelId] = { ...v };
  const byChannel = new Map<ReleaseChannelId, Array<{ parsed: ParsedAdaptiveReleaseAsset; sha256: string; size?: number }>>();
  for (const [rawName, rawHash] of Object.entries(params.sums)) {
    const parsed = parseAdaptiveReleaseAssetName(rawName, { allowPathPrefix: true }), sha256 = rawHash.trim().toLowerCase();
    if (!parsed || !HEX64_RE.test(sha256)) continue;
    const rawSize = params.sizes && Object.hasOwn(params.sizes, parsed.fileName) ? params.sizes[parsed.fileName] : undefined;
    const size = typeof rawSize === "number" && Number.isFinite(rawSize) && rawSize > 0 ? rawSize : undefined;
    (byChannel.get(parsed.channel) ?? byChannel.set(parsed.channel, []).get(parsed.channel)!).push({ parsed, sha256, size });
  }
  for (const [channel, list] of byChannel.entries()) {
    const bestVer = list.reduce((b, i) => (compareSemverLocal(i.parsed.version, b) > 0 ? i.parsed.version : b), list[0]!.parsed.version);
    const atVer = list.filter((i) => i.parsed.version === bestVer);
    const nonLegacy = atVer.filter((i) => i.parsed.brandSlug !== ASSET_LEGACY_PREFIX).sort((a, b) => brandSlugRank(a.parsed.brandSlug) - brandSlugRank(b.parsed.brandSlug))[0];
    const legacy = atVer.find((i) => i.parsed.brandSlug === ASSET_LEGACY_PREFIX);
    if (nonLegacy && legacy && nonLegacy.sha256 === legacy.sha256) {
      const size = nonLegacy.size ?? legacy.size;
      channels[channel] = {
        version: bestVer, tag: `v${bestVer}`, fileName: legacy.parsed.fileName, canonicalFileName: nonLegacy.parsed.fileName,
        ...(nonLegacy.parsed.brandSlug === ASSET_PREFIX ? { atmamisFileName: nonLegacy.parsed.fileName } : {}),
        legacyFileName: legacy.parsed.fileName, sha256: nonLegacy.sha256, ...(size !== undefined ? { size } : {}), updatedAt: nowIso,
      };
    } else {
      const winner = nonLegacy ?? legacy ?? atVer[0]!;
      channels[channel] = { version: bestVer, tag: `v${bestVer}`, fileName: winner.parsed.fileName, sha256: winner.sha256, ...(winner.size !== undefined ? { size: winner.size } : {}), updatedAt: nowIso };
    }
  }
  return { schema: 1, releaseVersion: cleanRelease, updatedAt: nowIso, channels };
}

/** Parses highest SemVer release version and asset hashes from a `SHA256SUMS` listing (any safe brand slug). */
export function releaseFromSums(listing: string): { version: string; sums: Record<string, string> } | null {
  const sums: Record<string, string> = {};
  let version = "";
  for (const line of listing.split("\n")) {
    const m = /^([0-9a-f]{64})\s+\*?(\S+)\s*$/i.exec(line.trim());
    if (!m) continue;
    sums[m[2]!] = m[1]!.toLowerCase();
    const parsed = parseAdaptiveReleaseAssetName(m[2]!, { allowPathPrefix: true });
    if (parsed && (!version || compareSemverLocal(parsed.version, version) > 0)) version = parsed.version;
  }
  return version ? { version, sums } : null;
}
