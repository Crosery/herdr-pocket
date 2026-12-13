import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, renameSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { Agent, AgentQuotaBar } from "@herdr-pocket/protocol";
import { Host } from "../src/host.ts";
import { clearUsageCachesForTest, getAgentUsageReport, getDefaultOmpQuotas, getHostOAuthQuotas } from "../src/usage.ts";

const before = new Date("2024-01-01T00:00:00Z");
const change = new Date("2025-01-01T00:00:00Z");
const after = new Date("2026-01-01T00:00:00Z");
const agent: Agent = {
  deviceId: "fixture", key: "fixture/hc:pane", localId: "pane", source: "hc", harness: "codex",
  status: "idle", isShell: false, updatedAt: 0, sessionKey: "codex:preferred",
};
const usage = (n: number) => ({ primary: { used_percent: n }, secondary: { used_percent: n / 2 } });
const live = (n: number) => Response.json({ rate_limit: usage(n) });
const codex = (bars: AgentQuotaBar[]) => bars.filter((b) => b.source === "codex");
const snapshot = () => codex(getHostOAuthQuotas().quotas);
const percentages = () => snapshot().map((bar) => bar.usedPct);

function fixture(t: TestContext, handle: (id: string, signal?: AbortSignal | null) => Response | Promise<Response>) {
  const home = mkdtempSync(join(tmpdir(), "pocket-switch-"));
  const dir = join(home, ".codex");
  const auth = join(dir, "auth.json");
  const pi = join(home, ".pi", "agent", "auth.json");
  mkdirSync(join(dir, "sessions"), { recursive: true });
  mkdirSync(join(home, ".pi", "agent"), { recursive: true });
  const env = {
    HOME: home, USERPROFILE: home, CODEX_HOME: dir, CLAUDE_CONFIG_DIR: join(home, ".claude"),
    GH_CONFIG_DIR: join(home, ".gh"), GH_TOKEN: "fixture", GITHUB_TOKEN: "fixture",
  };
  const oldEnv = Object.keys(env).map((key) => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  clearUsageCachesForTest();
  t.after(() => {
    clearUsageCachesForTest();
    for (const [key, old] of oldEnv) {
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
    }
    rmSync(home, { recursive: true, force: true });
  });
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, opts: RequestInit) => {
    if (!String(url).endsWith("/wham/usage")) return new Response(null, { status: 503 });
    const id = new Headers(opts.headers).get("ChatGPT-Account-Id") ?? "";
    calls.push(id);
    return handle(id, opts.signal);
  });
  const replace = (file: string, data: unknown, date: Date) => {
    const tmp = `${file}.next`;
    writeFileSync(tmp, JSON.stringify(data));
    utimesSync(tmp, date, date);
    renameSync(tmp, file);
  };
  const login = (id: string, date = change, email = `${id}@example.com`) => replace(auth, {
    auth_mode: "chatgpt", email, tokens: { account_id: id, access_token: ["probe", id].join(".") },
  }, date);
  const rollout = (id: string, n: number, date: Date, timestamp?: Date, accountId?: string) => replace(
    join(dir, "sessions", `rollout-${id}.jsonl`),
    { type: "event_msg", timestamp, payload: { type: "token_count", rate_limits: { ...usage(n), account_id: accountId } } }, date,
  );
  const piLogin = (id: string) => replace(pi, {
    "openai-codex": { type: "oauth", email: `${id}@example.com`, accountId: id, access: ["probe", id].join(".") },
  }, change);
  return { calls, login, piLogin, rollout, auth, apiKey: () => replace(auth, { auth_mode: "api_key" }, change) };
}

test("a live Codex response wins even over a newer matching-session rollout, one probe per burst", async (t) => {
  const f = fixture(t, () => live(24));
  f.login("alpha");
  f.rollout("preferred", 100, after);
  await Promise.all(Array.from({ length: 256 }, () => getDefaultOmpQuotas({ harness: "codex", sessionKey: agent.sessionKey })));
  await t.waitFor(() => assert.ok(snapshot().length));
  assert.deepEqual(percentages(), [24, 12]);
  assert.deepEqual(f.calls, ["alpha"]);
  assert.equal(snapshot()[0]?.account, "al***@example.com");
  assert.doesNotMatch(JSON.stringify(getHostOAuthQuotas()), /probe\.alpha|alpha@example/);
});

test("atomic same-size same-mtime switches invalidate host and both agent.usage hot reads before returning", async (t) => {
  const f = fixture(t, (id) => live(id === "alpha" ? 100 : 16));
  f.login("alpha");
  const host = new Host({ config: { deviceId: "fixture", name: "fixture", token: "fixture", server: "http://localhost:9" }, autoStartUniflo: false, log() {} });
  t.after(() => host.stop());
  host.agents = [agent];
  host["selfByKey"].set(agent.key, agent);
  const rpc = (lite: boolean) => host["handlers"]["agent.usage"]({ agent: agent.key, lite }, "fixture");
  await t.waitFor(() => assert.deepEqual(percentages(), [100, 50]));
  for (const lite of [true, false]) assert.equal(codex((await rpc(lite)).quotas)[0]?.usedPct, 100);
  f.login("bravo");
  for (const lite of [true, false]) {
    const report = await rpc(lite);
    assert.equal(report.authMode, "oauth");
    assert.deepEqual(codex(report.quotas), []);
  }
  for (let i = 0; i < 256; i++) {
    assert.deepEqual(snapshot(), []);
    assert.deepEqual(codex(await getDefaultOmpQuotas()), []);
    assert.deepEqual(codex((await getAgentUsageReport(agent, { lite: i % 2 === 0 })).quotas), []);
    assert.ok(!getHostOAuthQuotas({ forceRefresh: true }).accounts?.some((a) => a.account === "al***@example.com"));
  }
  await t.waitFor(() => assert.deepEqual(percentages(), [16, 8]));
  for (const lite of [true, false]) assert.equal(codex((await rpc(lite)).quotas)[0]?.account, "br***@example.com");
  assert.deepEqual(f.calls, ["alpha", "bravo"]);
  f.apiKey();
  assert.equal((await rpc(false)).authMode, "api_key");
  assert.deepEqual(snapshot(), []);
  f.login("alpha");
  await t.waitFor(() => assert.deepEqual(percentages(), [100, 50]));
  unlinkSync(f.auth);
  assert.deepEqual(getHostOAuthQuotas().accounts?.filter((a) => a.source === "codex"), []);
  assert.deepEqual(codex((await rpc(true)).quotas), []);
});

test("a slow response or usage report from the previous account cannot publish after a switch", async (t) => {
  let finish!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => { finish = resolve; });
  let oldSignal: AbortSignal | null | undefined;
  const f = fixture(t, (id, signal) => {
    if (id !== "alpha") return live(32);
    oldSignal = signal;
    return pending;
  });
  f.login("alpha", before);
  getHostOAuthQuotas();
  await t.waitFor(() => assert.ok(oldSignal));
  f.login("bravo");
  getHostOAuthQuotas();
  assert.equal(oldSignal?.aborted, true);
  await t.waitFor(() => assert.deepEqual(percentages(), [32, 16]));
  finish(live(100));
  await setImmediate();
  assert.deepEqual(percentages(), [32, 16]);
  let complete!: () => void;
  const wait = new Promise<never>((_, reject) => { complete = () => reject(new Error("no session")); });
  const report = getAgentUsageReport(agent, { lite: true, uniflo: { sessionUsage: () => wait, usage: async () => { throw new Error("unexpected window read"); } } });
  f.apiKey();
  complete();
  assert.deepEqual(codex((await report).quotas), []);
});

test("offline fallback rejects older files and stale events appended to a touched file, admits equality", async (t) => {
  const f = fixture(t, () => { throw new Error("offline"); });
  f.login("bravo");
  f.rollout("preferred", 100, before);
  f.rollout("touched", 98, after, before);
  f.rollout("valid", 42, change);
  await getDefaultOmpQuotas({ harness: "codex", sessionKey: agent.sessionKey });
  await t.waitFor(() => assert.ok(snapshot().length));
  assert.deepEqual(percentages(), [42, 21]);
  f.login("bravo", after);
  assert.deepEqual(snapshot(), []);
  await t.waitFor(() => assert.equal(getHostOAuthQuotas().accounts?.find((a) => a.source === "codex")?.status, "no_quota_api"));
  assert.deepEqual(percentages(), []);
  assert.deepEqual(f.calls, ["bravo", "bravo"]);
});

test("Pi cannot relabel a different Codex account's rollout, even with identical masked labels", async (t) => {
  const f = fixture(t, (id) => id === "alpha" ? live(12) : new Response(null, { status: 401 }));
  f.login("alpha");
  f.piLogin("alike");
  f.rollout("new", 100, after);
  await t.waitFor(() => assert.ok(getHostOAuthQuotas().accounts?.some((a) => a.source === "pi")));
  assert.equal(getHostOAuthQuotas().accounts?.find((a) => a.source === "pi")?.status, "expired");
  assert.deepEqual(getHostOAuthQuotas().quotas.filter((b) => b.source === "pi"), []);
  assert.deepEqual(f.calls.sort(), ["alike", "alpha"]);
  f.piLogin("alpha");
  await t.waitFor(() => assert.equal(getHostOAuthQuotas().accounts?.find((a) => a.source === "pi")?.status, "no_quota_api"));
  assert.deepEqual(f.calls.sort(), ["alike", "alpha"]);
});

for (const [name, oldTime, loginTime] of [
  ["preserved mtime", change, before],
  ["equal timestamps", change, change],
  ["future clock", after, change],
] as const) {
  test(`offline switch rejects pre-existing anonymous history with ${name} until ownership is proven`, async (t) => {
    const f = fixture(t, () => new Response(null, { status: 503 }));
    f.login("alpha", before);
    f.rollout("preferred", 100, oldTime, oldTime);
    await t.waitFor(() => assert.deepEqual(percentages(), [100, 50]));
    f.login("bravo", loginTime);
    const host = new Host({ config: { deviceId: "fixture", name: "fixture", token: "fixture", server: "http://localhost:9" }, autoStartUniflo: false, log() {} });
    t.after(() => host.stop());
    const refresh = async () => codex((await host.callLocal("host.quotas", { forceRefresh: true })).quotas);
    assert.deepEqual(await refresh(), []);
    f.rollout("preferred", 100, after);
    assert.deepEqual(await refresh(), []);
    f.rollout("verified", 20, after, after, "bravo");
    assert.deepEqual((await refresh()).map((bar) => bar.usedPct), [20, 10]);
  });
}

test("manual host.quotas refresh resolves to the current live windows in one RPC", async (t) => {
  const f = fixture(t, (id) => live(id === "alpha" ? 100 : 8));
  const host = new Host({ config: { deviceId: "fixture", name: "fixture", token: "fixture", server: "http://localhost:9" }, autoStartUniflo: false, log() {} });
  t.after(() => host.stop());
  f.login("alpha");
  await t.waitFor(() => assert.deepEqual(percentages(), [100, 50]));
  f.login("bravo");
  const response = await host.callLocal("host.quotas", { forceRefresh: true });
  assert.deepEqual(codex(response.quotas).map((bar) => bar.usedPct), [8, 4]);
  assert.deepEqual(f.calls, ["alpha", "bravo"]);
});
