/**
 * Regression guardrails for iOS TestFlight post-upload verification & distribution
 * (`scripts/ios-testflight-distribute.mjs` + `scripts/ios-sign-and-upload.sh`).
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  createAscJwt,
  formatTestFlightWhatsNew,
  parseBetaGroupTargets,
  pollAndDistributeTestFlightBuild,
} from "../../scripts/ios-testflight-distribute.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const SIGN_SCRIPT_PATH = path.join(REPO_ROOT, "scripts/ios-sign-and-upload.sh");

function decodeBase64UrlJson(segment: string): Record<string, unknown> {
  const padded = segment.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (segment.length % 4)) % 4);
  return JSON.parse(Buffer.from(padded, "base64").toString("utf8")) as Record<string, unknown>;
}

function decodeBase64UrlBuf(segment: string): Buffer {
  const padded = segment.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (segment.length % 4)) % 4);
  return Buffer.from(padded, "base64");
}

describe("iOS TestFlight ASC post-upload verification & distribution", () => {
  test("createAscJwt signs valid ES256 JWTs for both Team keys (iss) and Individual keys (sub=user)", () => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
    const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const nowSec = 1_760_000_000;

    const teamToken = createAscJwt({
      privateKeyPem,
      keyId: "TESTKEY123",
      issuerId: "00000000-0000-4000-8000-000000000001",
      nowSec,
    });
    const [tHead, tBody, tSig] = teamToken.split(".");
    assert.ok(tHead && tBody && tSig);
    assert.deepEqual(decodeBase64UrlJson(tHead), { alg: "ES256", kid: "TESTKEY123", typ: "JWT" });
    const teamPayload = decodeBase64UrlJson(tBody);
    assert.equal(teamPayload.iss, "00000000-0000-4000-8000-000000000001");
    assert.equal(teamPayload.sub, undefined);
    assert.equal(teamPayload.aud, "appstoreconnect-v1");
    assert.equal(teamPayload.iat, nowSec);
    assert.equal(
      crypto.verify(
        "sha256",
        Buffer.from(`${tHead}.${tBody}`),
        { key: publicKey, dsaEncoding: "ieee-p1363" },
        decodeBase64UrlBuf(tSig),
      ),
      true,
    );

    const indivToken = createAscJwt({
      privateKeyPem,
      keyId: "INDIVKEY99",
      issuerId: "",
      subject: "user",
      nowSec,
    });
    const [iHead, iBody, iSig] = indivToken.split(".");
    assert.ok(iHead && iBody && iSig);
    const indivPayload = decodeBase64UrlJson(iBody);
    assert.equal(indivPayload.sub, "user");
    assert.equal(indivPayload.iss, undefined);
    assert.equal(indivPayload.aud, "appstoreconnect-v1");
    assert.equal(
      crypto.verify(
        "sha256",
        Buffer.from(`${iHead}.${iBody}`),
        { key: publicKey, dsaEncoding: "ieee-p1363" },
        decodeBase64UrlBuf(iSig),
      ),
      true,
    );
  });

  test("pollAndDistributeTestFlightBuild polls until VALID, patches missing compliance, updates notes, assigns group & submits review", async (t) => {
    const { privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
    const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

    let pollCount = 0;
    let compliancePatchedOnServer = false;
    const requests: Array<{ method: string; url: string; body: unknown; auth: string }> = [];

    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const rawBody = Buffer.concat(chunks).toString("utf8");
        const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : null;
        const url = req.url ?? "/";
        const method = req.method ?? "GET";
        requests.push({ method, url, body, auth: String(req.headers.authorization ?? "") });

        res.setHeader("Content-Type", "application/json");
        if (method === "GET" && url.startsWith("/v1/builds?")) {
          pollCount += 1;
          const processingState = pollCount === 1 ? "PROCESSING" : "VALID";
          const internalState = compliancePatchedOnServer ? "IN_BETA_TESTING" : "MISSING_EXPORT_COMPLIANCE";
          res.end(
            JSON.stringify({
              data: [
                {
                  id: "build-uuid-31",
                  type: "builds",
                  attributes: {
                    version: "304631.291.1",
                    processingState,
                    usesNonExemptEncryption: compliancePatchedOnServer ? false : null,
                    expired: false,
                  },
                  relationships: {
                    buildBetaDetail: { data: { id: "detail-uuid-31", type: "buildBetaDetails" } },
                  },
                },
              ],
              included: [
                {
                  id: "detail-uuid-31",
                  type: "buildBetaDetails",
                  attributes: {
                    internalBuildState: internalState,
                    externalBuildState: compliancePatchedOnServer ? "WAITING_FOR_BETA_REVIEW" : "MISSING_EXPORT_COMPLIANCE",
                    autoNotifyEnabled: true,
                  },
                },
              ],
            }),
          );
          return;
        }
        if (method === "PATCH" && url === "/v1/builds/build-uuid-31") {
          compliancePatchedOnServer = true;
          res.end(JSON.stringify({ data: { id: "build-uuid-31", type: "builds" } }));
          return;
        }
        if (method === "GET" && url === "/v1/builds/build-uuid-31/betaBuildLocalizations") {
          res.end(JSON.stringify({ data: [] }));
          return;
        }
        if (method === "POST" && url === "/v1/betaBuildLocalizations") {
          res.statusCode = 201;
          res.end(JSON.stringify({ data: { id: "loc-zh-1", type: "betaBuildLocalizations" } }));
          return;
        }
        if (method === "GET" && url.startsWith("/v1/apps/1234567890/betaGroups")) {
          res.end(
            JSON.stringify({
              data: [
                { id: "grp-internal", type: "betaGroups", attributes: { name: "App Store Connect Users", isInternalGroup: true } },
                { id: "grp-external", type: "betaGroups", attributes: { name: "External Beta", isInternalGroup: false } },
              ],
            }),
          );
          return;
        }
        if (method === "POST" && url === "/v1/betaGroups/grp-external/relationships/builds") {
          res.statusCode = 204;
          res.end();
          return;
        }
        if (method === "POST" && url === "/v1/betaAppReviewSubmissions") {
          res.statusCode = 201;
          res.end(JSON.stringify({ data: { id: "review-sub-1", type: "betaAppReviewSubmissions" } }));
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ errors: [{ title: "Not Found", detail: `${method} ${url}` }] }));
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    t.after(() => server.close());
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    let fakeNow = 1_760_000_000_000;
    const result = await pollAndDistributeTestFlightBuild({
      privateKeyPem,
      keyId: "TESTKEY123",
      issuerId: "",
      subject: "user",
      appleId: "1234567890",
      bundleVersion: "304631.291.1",
      shortVersion: "0.3.46",
      betaGroups: parseBetaGroupTargets("External Beta"),
      whatsNew: formatTestFlightWhatsNew("修复 TestFlight 更新检测与 iOS 前台恢复稳定性"),
      baseUrl,
      timeoutMs: 60_000,
      pollIntervalMs: 10,
      sleepImpl: async (ms: number) => {
        fakeNow += ms;
      },
      nowImpl: () => fakeNow,
      log: () => {},
    });

    assert.equal(result.status, "valid");
    assert.equal(result.polls, 2);
    assert.equal(result.compliancePatched, true);
    assert.equal(result.whatsNewSet, true);
    assert.deepEqual(result.assignedGroups, ["External Beta"]);
    assert.equal(result.reviewSubmitted, true);
    assert.equal(result.build?.internalBuildState, "IN_BETA_TESTING");
    assert.ok(requests.every((r) => r.auth.startsWith("Bearer ")));
    const patchReq = requests.find((r) => r.method === "PATCH" && r.url === "/v1/builds/build-uuid-31");
    assert.deepEqual(patchReq?.body, {
      data: { id: "build-uuid-31", type: "builds", attributes: { usesNonExemptEncryption: false } },
    });
  });

  test("pollAndDistributeTestFlightBuild fails fast when Apple marks build INVALID", async () => {
    const { privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
    const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

    await assert.rejects(
      () =>
        pollAndDistributeTestFlightBuild({
          privateKeyPem,
          keyId: "TESTKEY123",
          issuerId: "",
          subject: "user",
          appleId: "1234567890",
          bundleVersion: "304631.291.1",
          baseUrl: "https://asc.example.test",
          timeoutMs: 5_000,
          pollIntervalMs: 10,
          fetchImpl: async () =>
            new Response(
              JSON.stringify({
                data: [
                  {
                    id: "build-invalid-1",
                    type: "builds",
                    attributes: { version: "304631.291.1", processingState: "INVALID", usesNonExemptEncryption: false },
                  },
                ],
                included: [],
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            ),
          log: () => {},
        }),
      /App Store Connect rejected build 304631\.291\.1.*processingState=INVALID/,
    );
  });

  test("scripts/ios-sign-and-upload.sh passes bash -n and wires post-upload TestFlight verification", () => {
    execFileSync("bash", ["-n", SIGN_SCRIPT_PATH], { stdio: "pipe" });
    const src = fs.readFileSync(SIGN_SCRIPT_PATH, "utf8");
    assert.match(src, /ios-testflight-distribute\.mjs/);
    assert.match(src, /IOS_TESTFLIGHT_DISTRIBUTE/);
    assert.match(src, /IOS_TESTFLIGHT_BETA_GROUPS/);
  });

  test("apps/mobile/app.json declares ITSAppUsesNonExemptEncryption=false and itms-beta URL scheme", () => {
    const appJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "apps/mobile/app.json"), "utf8")) as {
      expo?: { ios?: { infoPlist?: { ITSAppUsesNonExemptEncryption?: boolean; LSApplicationQueriesSchemes?: string[] } } };
    };
    const plist = appJson.expo?.ios?.infoPlist;
    assert.equal(plist?.ITSAppUsesNonExemptEncryption, false);
    assert.ok(plist?.LSApplicationQueriesSchemes?.includes("itms-beta"));
  });
});
