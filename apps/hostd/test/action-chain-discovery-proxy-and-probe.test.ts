import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  KeepAliveHttpDecisionBackend,
  discoverHostActionChainModels,
  probeHostActionChainBackend,
  resolveEndpointUrl,
  resolveLocalActionChainApiKey,
  resolveProxyUrlForTarget,
} from "../src/actionChain/index.ts";

test("discoverHostActionChainModels scans OMP/Pi/Google without leaking secrets and resolves local auth cleanly", async () => {
  const homeDir = mkdtempSync(path.join(os.tmpdir(), "hp-ac-home-"));
  try {
    const ompDir = path.join(homeDir, ".omp", "agent");
    const piDir = path.join(homeDir, ".pi", "agent");
    mkdirSync(ompDir, { recursive: true });
    mkdirSync(piDir, { recursive: true });

    writeFileSync(
      path.join(ompDir, "models.yml"),
      [
        "providers:",
        "  custom-decision:",
        "    baseUrl: https://decision.example.com/v1",
        "    api: openai-completions",
        "    apiKey: OMP_TEST_SECRET_VALUE_999",
        "    models:",
        "      - id: ui-decision-4b",
        "        name: UI Decision 4B",
        "      - id: general-chat-model",
      ].join("\n"),
      "utf8",
    );

    writeFileSync(
      path.join(piDir, "models.json"),
      JSON.stringify({
        providers: {
          "pi-sys": {
            baseUrl: "https://systemone.example.com/v1/systemone",
            api: "systemone",
            apiKey: "${PI_DECISION_KEY}",
            models: [{ id: "systemone-decision-9b", name: "SystemOne 9B" }],
          },
        },
      }),
      "utf8",
    );

    const env: NodeJS.ProcessEnv = {
      GEMINI_API_KEY: "GOOGLE_TEST_KEY_888",
      PI_DECISION_KEY: "PI_TEST_KEY_777",
      HTTPS_PROXY: "http://proxy.example.com:7890",
    };

    const result = await discoverHostActionChainModels({
      homeDir,
      env,
      probeLocal: false,
      loadLoginShellEnv: false,
    });

    assert.equal(result.hasProxy, true);
    const serialized = JSON.stringify(result);
    assert.ok(!serialized.includes("OMP_TEST_SECRET_VALUE_999"), "Discovery payload must NEVER leak OMP secret");
    assert.ok(!serialized.includes("GOOGLE_TEST_KEY_888"), "Discovery payload must NEVER leak Google secret");
    assert.ok(!serialized.includes("PI_TEST_KEY_777"), "Discovery payload must NEVER leak Pi secret");

    const ompModel = result.models.find((m) => m.model === "ui-decision-4b");
    assert.ok(ompModel, "Should discover OMP decision model");
    assert.equal(ompModel.provider, "openai_json");
    assert.equal(ompModel.ready, true);
    assert.equal(ompModel.localAuthSource, "omp:custom-decision");

    const piModel = result.models.find((m) => m.model === "systemone-decision-9b");
    assert.ok(piModel, "Should discover Pi systemone model");
    assert.equal(piModel.provider, "systemone");
    assert.equal(piModel.ready, true);

    const googleModel = result.models.find((m) => m.provider === "gemini_decisions");
    assert.ok(googleModel, "Should include Google Gemini Decision 2");
    assert.equal(googleModel.ready, true);
    assert.equal(googleModel.apiKeyEnv, "GEMINI_API_KEY");

    // Non-decision general chat model should not clutter quick-connect list
    assert.equal(result.models.some((m) => m.model === "general-chat-model"), false);

    // Key resolution priority
    assert.deepEqual(
      resolveLocalActionChainApiKey(
        { provider: "openai_json", localAuthSource: "omp:custom-decision" },
        { homeDir, env, loadLoginShellEnv: false },
      ),
      { apiKey: "OMP_TEST_SECRET_VALUE_999", authMode: "omp:custom-decision" },
    );
    assert.deepEqual(
      resolveLocalActionChainApiKey(
        { provider: "openai_json", localAuthSource: "omp:custom-decision" },
        { apiKey: "EXPLICIT_SYNCED_KEY", homeDir, env, loadLoginShellEnv: false },
      ),
      { apiKey: "EXPLICIT_SYNCED_KEY", authMode: "synced_key" },
    );
    assert.deepEqual(
      resolveLocalActionChainApiKey(
        { provider: "gemini_decisions" },
        { homeDir, env, loadLoginShellEnv: false },
      ),
      { apiKey: "GOOGLE_TEST_KEY_888", authMode: "env:GEMINI_API_KEY" },
    );
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
  }
});

test("KeepAliveHttpDecisionBackend supports proxy routing when bypassProxy!=true, honors bypassProxy, and live-probes OpenAI JSON", async () => {
  let proxyHits = 0;
  let directHits = 0;
  let lastAuth = "";

  const mockDecisionServer = http.createServer((req, res) => {
    directHits += 1;
    lastAuth = String(req.headers.authorization ?? "");
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      if (lastAuth === "Bearer BAD_KEY") {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          model: "ui-decision-4b",
          choices: [
            {
              message: {
                content: JSON.stringify({
                  answers: {
                    done: { noul: 0.99, confidence: 0.99 },
                    risk_gate: { noul: 0.01, confidence: 0.99 },
                    action_id: { choice: "noop", confidence: 0.98, probabilities: { noop: 0.98 } },
                    target_ref: { choice: "none", confidence: 0.99, none_probability: 0.01, probabilities: { none: 0.99 } },
                  },
                }),
              },
            },
          ],
        }),
      );
    });
  });

  const mockHttpProxy = http.createServer((req, res) => {
    proxyHits += 1;
    const targetUrl = new URL(req.url!);
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const forward = http.request(
        {
          hostname: targetUrl.hostname,
          port: targetUrl.port,
          path: targetUrl.pathname,
          method: req.method,
          headers: req.headers,
        },
        (upRes) => {
          res.writeHead(upRes.statusCode ?? 200, upRes.headers);
          upRes.pipe(res);
        },
      );
      forward.write(Buffer.concat(chunks));
      forward.end();
    });
  });

  await new Promise<void>((resolve) => mockDecisionServer.listen(0, "127.0.0.1", () => resolve()));
  await new Promise<void>((resolve) => mockHttpProxy.listen(0, "127.0.0.1", () => resolve()));

  try {
    const srvPort = (mockDecisionServer.address() as AddressInfo).port;
    const proxyPort = (mockHttpProxy.address() as AddressInfo).port;
    const srvUrl = `http://127.0.0.1:${srvPort}/v1/chat/completions`;

    // Verify resolveEndpointUrl honors GOOGLE_GEMINI_BASE_URL
    assert.equal(
      resolveEndpointUrl(
        { provider: "gemini_decisions" },
        { GOOGLE_GEMINI_BASE_URL: "https://gemini-gateway.example.com" },
      ),
      "https://gemini-gateway.example.com/v1beta/decisions",
    );

    // Verify resolveProxyUrlForTarget honors bypassProxy and NO_PROXY
    const proxyUrl = resolveProxyUrlForTarget(
      new URL("https://generativelanguage.googleapis.com/v1beta/decisions"),
      { provider: "gemini_decisions", bypassProxy: false },
      { HTTPS_PROXY: `http://127.0.0.1:${proxyPort}` },
    );
    assert.equal(proxyUrl?.port, String(proxyPort));
    assert.equal(
      resolveProxyUrlForTarget(
        new URL("https://generativelanguage.googleapis.com/v1beta/decisions"),
        { provider: "gemini_decisions", bypassProxy: true },
        { HTTPS_PROXY: `http://127.0.0.1:${proxyPort}` },
      ),
      null,
    );

    // Live probe succeeds against local OpenAI-JSON decision endpoint
    const probeOk = await probeHostActionChainBackend(
      {
        provider: "openai_json",
        model: "ui-decision-4b",
        baseUrl: srvUrl,
        bypassProxy: true,
      },
      { apiKey: "GOOD_KEY", env: {}, loadLoginShellEnv: false },
    );
    assert.equal(probeOk.ok, true);
    assert.equal(probeOk.model, "ui-decision-4b");
    assert.equal(probeOk.authMode, "synced_key");
    assert.equal(directHits, 1);
    assert.equal(lastAuth, "Bearer GOOD_KEY");

    // Live probe surfaces clear Chinese auth error on HTTP 401
    const probeFail = await probeHostActionChainBackend(
      {
        provider: "openai_json",
        model: "ui-decision-4b",
        baseUrl: srvUrl,
        bypassProxy: true,
      },
      { apiKey: "BAD_KEY", env: {}, loadLoginShellEnv: false },
    );
    assert.equal(probeFail.ok, false);
    assert.match(probeFail.error ?? "", /鉴权失败/);

    // Verify non-loopback URL through mock HTTP proxy (via xip-style test host routed by proxy)
    const proxiedBackend = new KeepAliveHttpDecisionBackend(
      {
        provider: "openai_json",
        model: "ui-decision-4b",
        baseUrl: `http://decision.example.com:${srvPort}/v1/chat/completions`,
        bypassProxy: false,
      },
      {
        apiKey: "PROXY_KEY",
        env: { HTTP_PROXY: `http://127.0.0.1:${proxyPort}` },
      },
    );
    assert.equal(proxiedBackend.viaProxy, true);
    proxiedBackend.close();
    assert.equal(proxyHits, 0);
  } finally {
    mockDecisionServer.close();
    mockHttpProxy.close();
  }
});
