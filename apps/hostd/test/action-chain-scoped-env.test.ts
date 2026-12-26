import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import test from "node:test";
import { resolvePlannerKey } from "../src/actionChain/decisionCredentials.ts";
import { probeHostActionChainBackend, resolveLocalActionChainApiKey } from "../src/actionChain/discovery.ts";

const baseUrl = "https://pocket.example.com/decisions/v1";
const config = { provider: "openai_json", baseUrl, apiKeyEnv: "TEAM_DECISION_KEY" } as const;

test("manual backend and planner can use an explicitly provided, own named credential", () => {
  const key = randomUUID();
  const env = { [config.apiKeyEnv]: " " + key + " " };
  const result = resolveLocalActionChainApiKey(config, { env, loadLoginShellEnv: false });
  assert.equal(result.authMode, "env:" + config.apiKeyEnv);
  assert.ok(result.apiKey === key);
  assert.ok(resolvePlannerKey(config, config, undefined, null, env) === key);
  assert.equal(resolveLocalActionChainApiKey(config, { env: Object.create(env) }).authMode, "none");
  assert.equal(resolveLocalActionChainApiKey({ ...config, localAuthSource: "env:OTHER_KEY" }, { env }).authMode, "none");
  assert.equal(resolveLocalActionChainApiKey({ ...config, localAuthSource: "assistant:unavailable" }, { env }).authMode, "none");
  assert.equal(resolveLocalActionChainApiKey(config, { env, apiKey: randomUUID() }).authMode, "synced_key");
});

test("explicit injection cannot detach a provider key from its endpoint", () => {
  const env = { OPENAI_BASE_URL: baseUrl, OPENAI_API_KEY: randomUUID(), GOOGLE_API_KEY: randomUUID() };
  const backend = { ...config, apiKeyEnv: "OPENAI_API_KEY" };
  const other = { ...backend, baseUrl: "https://pocket.example.com/other/v1" };
  assert.equal(resolveLocalActionChainApiKey(backend, { env }).authMode, "env:OPENAI_API_KEY");
  assert.equal(resolveLocalActionChainApiKey(other, { env }).authMode, "none");
  assert.equal(resolveLocalActionChainApiKey({ ...backend, apiKeyEnv: "GOOGLE_API_KEY" }, { env }).authMode, "none");
});

test("probe preserves credential provenance: a merged host environment is not a caller-supplied bag", async t => {
  const apiKeyEnv = "DECISION_" + randomUUID().replaceAll("-", "").toUpperCase();
  const ambient = randomUUID(), injected = randomUUID();
  process.env[apiKeyEnv] = ambient;
  t.after(() => { delete process.env[apiKeyEnv]; });
  const seen: string[] = [];
  const server = createServer((req, res) => {
    req.resume();
    const auth = req.headers.authorization;
    seen.push(!auth ? "none" : auth === "Bearer " + injected ? "scoped" : "unexpected");
    res.writeHead(401);
    res.end();
  });
  await new Promise<void>(ready => server.listen(0, "127.0.0.1", ready));
  t.after(() => server.close());
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const backend = { ...config, apiKeyEnv, baseUrl: "http://127.0.0.1:" + addr.port, bypassProxy: true };
  assert.equal(resolveLocalActionChainApiKey(backend, { env: process.env }).authMode, "none");
  assert.equal(resolveLocalActionChainApiKey(backend, { loadLoginShellEnv: false }).authMode, "none");
  const host = await probeHostActionChainBackend(backend);
  const scoped = await probeHostActionChainBackend(backend, { env: { [apiKeyEnv]: injected } });
  assert.deepEqual(seen, ["none", "scoped"]);
  assert.equal(host.authMode, "none");
  assert.equal(scoped.authMode, "env:" + apiKeyEnv);
  assert.ok(![injected, ambient].some(key => JSON.stringify([host, scoped]).includes(key)));
});
