import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { DecisionBackendConfig } from "@herdr-pocket/protocol";
import {
  KeepAliveHttpDecisionBackend, probeHostActionChainBackend, resolveLocalActionChainApiKey,
  resolveLiveLlmPlannerConfigFromEnv,
} from "../src/actionChain/index.ts";

import { resolvePlannerKey } from "../src/actionChain/decisionCredentials.ts";

const primary = "https://pocket.example.com/team/v1beta";
const other = "https://pocket.example.com/other/v1beta";
const gemini = { provider: "gemini_decisions" } as const;

test("decision credentials follow the locally selected endpoint, never a client-selected environment name", () => {
  const env = { GOOGLE_GEMINI_BASE_URL: primary, GEMINI_API_KEY: randomUUID(), UNRELATED_API_KEY: randomUUID() };
  for (const config of [
    { ...gemini, baseUrl: other },
    { ...gemini, baseUrl: other, apiKeyEnv: "GEMINI_API_KEY" },
    { ...gemini, baseUrl: other, localAuthSource: "env:GEMINI_API_KEY" },
    { ...gemini, apiKeyEnv: "UNRELATED_API_KEY" },
    { ...gemini, localAuthSource: "env:UNRELATED_API_KEY" },
    { ...gemini, localAuthSource: "assistant:missing" },
    { provider: "openai_json", baseUrl: other, apiKeyEnv: "GEMINI_API_KEY" },
  ] satisfies DecisionBackendConfig[]) {
    const auth = resolveLocalActionChainApiKey(config, { env });
    assert.equal(auth.authMode, "none");
    assert.equal(Boolean(auth.apiKey), false);
    const client = new KeepAliveHttpDecisionBackend(config, { env });
    try {
      assert.equal(Boolean(Reflect.get(client, "apiKey")), false, "transport must not silently reattach a key");
    } finally {
      client.close();
    }
  }
  for (const baseUrl of [undefined, primary, primary + "/decisions"]) {
    const auth = resolveLocalActionChainApiKey({ ...gemini, baseUrl }, { env });
    assert.equal(auth.authMode, "env:GEMINI_API_KEY");
    assert.ok(auth.apiKey === env.GEMINI_API_KEY);
  }
});

test("local discovery labels cannot move credentials to another tenant or protocol", t => {
  const homeDir = mkdtempSync(join(tmpdir(), "pocket-action-scope-"));
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));
  const location = join(homeDir, ".pi", "agent");
  mkdirSync(location, { recursive: true });
  const baseUrl = "https://pocket.example.com/team/v1";
  const env = { TEAM_API_KEY: randomUUID() };
  const model = "ui-decision";
  writeFileSync(join(location, "models.json"), JSON.stringify({ providers: {
    team: { baseUrl, api: "openai-completions", apiKey: "${TEAM_API_KEY}", models: [{ id: model }] },
  } }));
  const backend = { provider: "openai_json", baseUrl, model, localAuthSource: "pi:team", apiKeyEnv: "TEAM_API_KEY" } as const;
  const auth = (config: DecisionBackendConfig) => resolveLocalActionChainApiKey(config, { homeDir, env });
  assert.ok(auth(backend).apiKey === env.TEAM_API_KEY);
  assert.equal(auth({ ...backend, baseUrl: other }).authMode, "none");
  assert.equal(auth({ ...backend, provider: "gemini_decisions" }).authMode, "none");
  assert.equal(auth({ ...backend, localAuthSource: "pi:unknown" }).authMode, "none");
});

test("planner environment never combines a URL and a key from separate configurations", () => {
  const apiKey = randomUUID();
  assert.equal(resolveLiveLlmPlannerConfigFromEnv({ ACTION_CHAIN_LLM_BASE_URL: primary, OPENAI_API_KEY: apiKey }) === null, true);
  assert.equal(resolveLiveLlmPlannerConfigFromEnv({ ACTION_CHAIN_LLM_API_KEY: apiKey, OPENAI_BASE_URL: other }) === null, true);
  assert.ok(resolveLiveLlmPlannerConfigFromEnv({ ACTION_CHAIN_LLM_BASE_URL: primary, ACTION_CHAIN_LLM_API_KEY: apiKey })?.apiKey === apiKey);
});

test("an upstream error echo is scrubbed before the probe returns to a viewer", async t => {
  const apiKey = randomUUID();
  const service = createServer((req, res) => {
    req.resume();
    res.writeHead(400);
    res.end("Invalid header: " + req.headers.authorization);
  });
  await new Promise<void>(resolve => service.listen(0, "127.0.0.1", resolve));
  t.after(() => service.close());
  const addr = service.address();
  assert.ok(addr && typeof addr === "object");
  const probe = await probeHostActionChainBackend(
    { provider: "openai_json", model: "decision", baseUrl: "http://127.0.0.1:" + addr.port },
    { apiKey, env: {}, loadLoginShellEnv: false },
  );
  assert.equal(probe.ok, false);
  assert.equal(JSON.stringify(probe).includes(apiKey), false);
  assert.match(probe.error ?? "", /400/);
});

test("tactical planning does not carry the lower-tier key across endpoints or protocols", () => {
  const key = randomUUID();
  const source = { provider: "openai_json", baseUrl: primary } as const;
  const local = { baseUrl: other, apiKey: randomUUID() };
  assert.ok(resolvePlannerKey({ baseUrl: primary }, source, key, local) === key);
  assert.ok(resolvePlannerKey({ baseUrl: other }, source, key, local) === local.apiKey);
  assert.equal(Boolean(resolvePlannerKey({ baseUrl: other }, source, key, null)), false);
  assert.equal(Boolean(resolvePlannerKey({ baseUrl: primary }, { ...gemini, baseUrl: primary }, key, null)), false);
});
