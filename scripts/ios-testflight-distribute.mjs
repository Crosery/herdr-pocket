#!/usr/bin/env node
/**
 * App Store Connect post-upload verification & TestFlight distribution helper.
 *
 * After `xcrun altool --upload-package` finishes uploading an IPA, Apple processes the binary
 * asynchronously. Without polling App Store Connect API, CI reports green even when Apple marks
 * the build INVALID, holds it on missing export compliance, or leaves it unassigned to external
 * TestFlight beta groups.
 *
 * Zero external dependencies: uses Node's built-in `node:crypto` (ES256 JWT) and `fetch`.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_ASC_BASE_URL = "https://api.appstoreconnect.apple.com";
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000; // Apple typical build processing window (10 min)
const DEFAULT_POLL_INTERVAL_MS = 15 * 1000;
const JWT_LIFETIME_SEC = 15 * 60; // ASC max is 20 min; keep safely below ceiling
const MAX_WHATS_NEW_CHARS = 3_900; // ASC betaBuildLocalizations limit is 4000 chars

function base64UrlEncode(input) {
  return Buffer.from(input)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

/**
 * Signs an App Store Connect API v1 ES256 JWT using either a Team key (`iss` + `kid`)
 * or an Individual API key (`sub: "user"`, `kid`, no `iss`).
 */
export function createAscJwt({
  privateKeyPem,
  keyId,
  issuerId,
  subject = "",
  nowSec = Math.floor(Date.now() / 1000),
}) {
  if (!privateKeyPem || !keyId) {
    throw new Error("createAscJwt requires privateKeyPem and keyId");
  }
  const header = { alg: "ES256", kid: keyId, typ: "JWT" };
  const isIndividual = subject.trim().toLowerCase() === "user";
  const payload = isIndividual
    ? { sub: "user", iat: nowSec, exp: nowSec + JWT_LIFETIME_SEC, aud: "appstoreconnect-v1" }
    : { iss: issuerId, iat: nowSec, exp: nowSec + JWT_LIFETIME_SEC, aud: "appstoreconnect-v1" };
  if (!isIndividual && !issuerId) {
    throw new Error("createAscJwt requires issuerId for Team API keys");
  }
  const signingInput = `${base64UrlEncode(JSON.stringify(header))}.${base64UrlEncode(JSON.stringify(payload))}`;
  const signature = crypto.sign("sha256", Buffer.from(signingInput), {
    key: privateKeyPem,
    dsaEncoding: "ieee-p1363",
  });
  return `${signingInput}.${base64UrlEncode(signature)}`;
}

/** Extracts the target build and its linked `buildBetaDetail` from an ASC `/v1/builds` response. */
export function selectTargetBuild(responseJson, bundleVersion) {
  const builds = Array.isArray(responseJson?.data) ? responseJson.data : [];
  const included = Array.isArray(responseJson?.included) ? responseJson.included : [];
  const match = builds.find((b) => String(b?.attributes?.version ?? "") === String(bundleVersion)) ?? builds[0];
  if (!match) return null;
  const detailId = match?.relationships?.buildBetaDetail?.data?.id;
  const betaDetail = included.find((inc) => inc?.type === "buildBetaDetails" && (!detailId || inc?.id === detailId));
  return {
    id: String(match.id),
    version: String(match?.attributes?.version ?? ""),
    processingState: String(match?.attributes?.processingState ?? "UNKNOWN"),
    usesNonExemptEncryption: match?.attributes?.usesNonExemptEncryption ?? null,
    expired: Boolean(match?.attributes?.expired),
    internalBuildState: String(betaDetail?.attributes?.internalBuildState ?? ""),
    externalBuildState: String(betaDetail?.attributes?.externalBuildState ?? ""),
    autoNotifyEnabled: betaDetail?.attributes?.autoNotifyEnabled ?? null,
  };
}

/** Parses comma/semicolon-separated beta group names or IDs. */
export function parseBetaGroupTargets(raw) {
  if (!raw || typeof raw !== "string") return [];
  return [...new Set(raw.split(/[,;\n]+/).map((s) => s.trim()).filter(Boolean))];
}

/** Trims markdown release notes cleanly to fit ASC TestFlight "What to Test" limits. */
export function formatTestFlightWhatsNew(raw) {
  if (!raw || typeof raw !== "string") return "";
  const cleaned = raw.replace(/\r\n/g, "\n").trim();
  if (!cleaned) return "";
  return cleaned.length > MAX_WHATS_NEW_CHARS ? `${cleaned.slice(0, MAX_WHATS_NEW_CHARS - 1)}…` : cleaned;
}

async function ascRequest({ baseUrl, token, method = "GET", apiPath, body, fetchImpl = fetch }) {
  const url = `${baseUrl.replace(/\/+$/, "")}${apiPath}`;
  const res = await fetchImpl(url, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  if (!res.ok) {
    const detail = json?.errors?.[0]?.detail || json?.errors?.[0]?.title || text.slice(0, 240) || `HTTP ${res.status}`;
    const err = new Error(`ASC ${method} ${apiPath} failed (${res.status}): ${detail}`);
    err.status = res.status;
    err.ascErrors = json?.errors;
    throw err;
  }
  return json;
}

/**
 * Waits for Apple TestFlight processing on the uploaded build, repairs missing export compliance
 * via ASC API if flagged, optionally sets "What to Test" notes and assigns configured beta groups.
 */
export async function pollAndDistributeTestFlightBuild(opts) {
  const {
    privateKeyPem,
    keyId,
    issuerId,
    subject = "",
    appleId,
    bundleVersion,
    shortVersion = "",
    betaGroups = [],
    whatsNew = "",
    baseUrl = DEFAULT_ASC_BASE_URL,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    fetchImpl = fetch,
    sleepImpl = (ms) => new Promise((r) => setTimeout(r, ms)),
    nowImpl = () => Date.now(),
    log = (msg) => console.log(msg),
  } = opts;

  if (!appleId || !bundleVersion) {
    throw new Error("appleId and bundleVersion are required for TestFlight verification");
  }

  const getToken = () =>
    createAscJwt({
      privateKeyPem,
      keyId,
      issuerId,
      subject,
      nowSec: Math.floor(nowImpl() / 1000),
    });

  const startedAt = nowImpl();
  const deadline = startedAt + Math.max(1_000, timeoutMs);
  let build = null;
  let polls = 0;

  while (true) {
    polls += 1;
    const token = getToken();
    const qs = new URLSearchParams({
      "filter[app]": String(appleId),
      "filter[version]": String(bundleVersion),
      include: "buildBetaDetail",
      limit: "5",
    });
    const resp = await ascRequest({
      baseUrl,
      token,
      apiPath: `/v1/builds?${qs.toString()}`,
      fetchImpl,
    });
    build = selectTargetBuild(resp, bundleVersion);
    if (build) {
      log(
        `[testflight] Poll #${polls}: build ${build.version} (${build.id}) processingState=${build.processingState} internal=${build.internalBuildState || "-"} external=${build.externalBuildState || "-"}`,
      );
      if (build.processingState === "VALID") break;
      if (build.processingState === "INVALID" || build.processingState === "FAILED") {
        throw new Error(
          `App Store Connect rejected build ${build.version} (${build.id}) after upload: processingState=${build.processingState}`,
        );
      }
    } else {
      log(`[testflight] Poll #${polls}: build ${bundleVersion} not yet visible in App Store Connect`);
    }
    if (nowImpl() >= deadline) {
      return {
        status: "processing_timeout",
        build,
        compliancePatched: false,
        whatsNewSet: false,
        assignedGroups: [],
        reviewSubmitted: false,
        polls,
      };
    }
    await sleepImpl(pollIntervalMs);
  }

  let compliancePatched = false;
  const needsCompliance =
    build.usesNonExemptEncryption === null ||
    build.internalBuildState === "MISSING_EXPORT_COMPLIANCE" ||
    build.externalBuildState === "MISSING_EXPORT_COMPLIANCE";
  if (needsCompliance) {
    log(`[testflight] Patching usesNonExemptEncryption=false on build ${build.id}...`);
    await ascRequest({
      baseUrl,
      token: getToken(),
      method: "PATCH",
      apiPath: `/v1/builds/${encodeURIComponent(build.id)}`,
      body: {
        data: {
          id: build.id,
          type: "builds",
          attributes: { usesNonExemptEncryption: false },
        },
      },
      fetchImpl,
    });
    compliancePatched = true;
    build.usesNonExemptEncryption = false;
  }

  let whatsNewSet = false;
  const noteText = formatTestFlightWhatsNew(whatsNew);
  if (noteText) {
    try {
      const locList = await ascRequest({
        baseUrl,
        token: getToken(),
        apiPath: `/v1/builds/${encodeURIComponent(build.id)}/betaBuildLocalizations`,
        fetchImpl,
      });
      const existing = Array.isArray(locList?.data)
        ? locList.data.find((l) => l?.attributes?.locale === "zh-Hans") ?? locList.data[0]
        : null;
      if (existing?.id) {
        await ascRequest({
          baseUrl,
          token: getToken(),
          method: "PATCH",
          apiPath: `/v1/betaBuildLocalizations/${encodeURIComponent(existing.id)}`,
          body: {
            data: { id: existing.id, type: "betaBuildLocalizations", attributes: { whatsNew: noteText } },
          },
          fetchImpl,
        });
      } else {
        await ascRequest({
          baseUrl,
          token: getToken(),
          method: "POST",
          apiPath: "/v1/betaBuildLocalizations",
          body: {
            data: {
              type: "betaBuildLocalizations",
              attributes: { locale: "zh-Hans", whatsNew: noteText },
              relationships: { build: { data: { id: build.id, type: "builds" } } },
            },
          },
          fetchImpl,
        });
      }
      whatsNewSet = true;
    } catch (err) {
      log(`[testflight] Warning: could not update betaBuildLocalizations: ${err.message}`);
    }
  }

  const assignedGroups = [];
  let reviewSubmitted = false;
  const wantedGroups = Array.isArray(betaGroups) ? betaGroups : parseBetaGroupTargets(betaGroups);
  if (wantedGroups.length > 0) {
    const groupsResp = await ascRequest({
      baseUrl,
      token: getToken(),
      apiPath: `/v1/apps/${encodeURIComponent(appleId)}/betaGroups?limit=100`,
      fetchImpl,
    });
    const allGroups = Array.isArray(groupsResp?.data) ? groupsResp.data : [];
    const matched = allGroups.filter((g) => {
      const id = String(g?.id ?? "");
      const name = String(g?.attributes?.name ?? "");
      return wantedGroups.some((w) => w === id || w.toLowerCase() === name.toLowerCase());
    });
    let hasExternalGroup = false;
    for (const grp of matched) {
      await ascRequest({
        baseUrl,
        token: getToken(),
        method: "POST",
        apiPath: `/v1/betaGroups/${encodeURIComponent(grp.id)}/relationships/builds`,
        body: { data: [{ id: build.id, type: "builds" }] },
        fetchImpl,
      });
      assignedGroups.push(String(grp?.attributes?.name || grp.id));
      if (!grp?.attributes?.isInternalGroup) hasExternalGroup = true;
    }
    if (hasExternalGroup) {
      try {
        await ascRequest({
          baseUrl,
          token: getToken(),
          method: "POST",
          apiPath: "/v1/betaAppReviewSubmissions",
          body: {
            data: {
              type: "betaAppReviewSubmissions",
              relationships: { build: { data: { id: build.id, type: "builds" } } },
            },
          },
          fetchImpl,
        });
        reviewSubmitted = true;
      } catch (err) {
        // 409 already submitted is harmless on retries
        if (err.status !== 409) {
          log(`[testflight] Warning: betaAppReviewSubmissions returned ${err.message}`);
        }
      }
    }
  }

  // Re-fetch build state after compliance patch / group assignment for accurate reporting.
  if (compliancePatched || assignedGroups.length > 0) {
    try {
      const qs = new URLSearchParams({
        "filter[app]": String(appleId),
        "filter[version]": String(bundleVersion),
        include: "buildBetaDetail",
        limit: "5",
      });
      const refreshed = await ascRequest({ baseUrl, token: getToken(), apiPath: `/v1/builds?${qs}`, fetchImpl });
      build = selectTargetBuild(refreshed, bundleVersion) ?? build;
    } catch {
      // Keep previous build snapshot if refresh fails transiently.
    }
  }

  return {
    status: "valid",
    shortVersion,
    build,
    compliancePatched,
    whatsNewSet,
    assignedGroups,
    reviewSubmitted,
    polls,
  };
}

function parseCliArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) continue;
    const key = arg.slice(2);
    const val = argv[i + 1];
    if (val !== undefined && !val.startsWith("--")) {
      out[key] = val;
      i += 1;
    } else {
      out[key] = "true";
    }
  }
  return out;
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  const p8Path = args.p8 || process.env.IOS_ASC_P8_PATH || "";
  const privateKeyPem = p8Path && fs.existsSync(p8Path) ? fs.readFileSync(p8Path, "utf8") : "";
  const keyId = args["key-id"] || process.env.IOS_ASC_KEY_ID || "";
  const issuerId = args["issuer-id"] || process.env.IOS_ASC_ISSUER_ID || "";
  const subject = args.subject ?? process.env.IOS_ASC_KEY_SUBJECT ?? "";
  const appleId = args["apple-id"] || process.env.IOS_APP_APPLE_ID || "";
  const bundleVersion = args["bundle-version"] || "";
  const shortVersion = args["short-version"] || "";
  const betaGroups = parseBetaGroupTargets(args["beta-groups"] ?? process.env.IOS_TESTFLIGHT_BETA_GROUPS ?? "");
  const notesFile = args["notes-file"] || "";
  const whatsNew = notesFile && fs.existsSync(notesFile) ? fs.readFileSync(notesFile, "utf8") : "";
  const timeoutSec = Number.parseInt(args["timeout-sec"] || process.env.IOS_TESTFLIGHT_WAIT_TIMEOUT_SEC || "600", 10);
  const pollSec = Number.parseInt(args["poll-sec"] || "15", 10);
  const summaryOut = args["summary-out"] || "";

  if (!privateKeyPem || !keyId || !appleId || !bundleVersion) {
    console.error("Usage: node scripts/ios-testflight-distribute.mjs --p8 <file> --key-id <id> --apple-id <id> --bundle-version <ver>");
    process.exit(2);
  }

  const result = await pollAndDistributeTestFlightBuild({
    privateKeyPem,
    keyId,
    issuerId,
    subject,
    appleId,
    bundleVersion,
    shortVersion,
    betaGroups,
    whatsNew,
    timeoutMs: Number.isFinite(timeoutSec) && timeoutSec > 0 ? timeoutSec * 1000 : DEFAULT_TIMEOUT_MS,
    pollIntervalMs: Number.isFinite(pollSec) && pollSec > 0 ? pollSec * 1000 : DEFAULT_POLL_INTERVAL_MS,
  });

  if (summaryOut) {
    fs.mkdirSync(path.dirname(summaryOut), { recursive: true });
    fs.writeFileSync(summaryOut, JSON.stringify(result, null, 2));
  }
  console.log(`[testflight] Result: ${JSON.stringify({ status: result.status, processingState: result.build?.processingState, internalBuildState: result.build?.internalBuildState, externalBuildState: result.build?.externalBuildState, compliancePatched: result.compliancePatched, assignedGroups: result.assignedGroups, reviewSubmitted: result.reviewSubmitted })}`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  main().catch((err) => {
    console.error(`::error::TestFlight post-upload verification failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
