import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Agent } from "@herdr-pocket/protocol";
import { Host } from "../src/host.ts";
import { SessionHints } from "../src/sessionhint.ts";
import { AgentSessionRestorer, extractSessionIdFromArgv, withCodexResumeCwdFlag } from "../src/sessionRestore.ts";
import { UnifloAdapter, type UnifloSession } from "../src/uniflo.ts";

const ROOT = "10000000-1111-4222-8333-444444444444";
const CHILD = "20000000-1111-4222-8333-444444444444";
const OTHER = "30000000-1111-4222-8333-444444444444";
const cwd = "/work/repo";

function root(harness: string, id: string, fields: Partial<UnifloSession> = {}): UnifloSession {
  return { key: `${harness}:${id}`, harness, cwd, updated_at: Date.now(), status: "idle", ...fields };
}

test("Codex reopened in a different shell cwd binds its older PID-less session before the next turn", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "pocket-session-bind-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const codexHome = join(home, ".codex");
  await mkdir(codexHome);
  const name = "Build a responsive animation";
  await writeFile(join(codexHome, "session_index.jsonl"), JSON.stringify({ id: ROOT, thread_name: name }) + "\n");
  const now = Date.now();
  const old = root("codex", ROOT, {
    started_at: now - 3_600_000,
    updated_at: now - 1_800_000,
    preview: "Please create an animated demo.",
  });
  const host = new Host({ config: { server: "http://localhost:9", token: "test", deviceId: "device", name: "test" }, log: () => {} });
  t.after(() => host.stop());
  host.sources = ["uniflo"];
  host.sessionHints = new SessionHints(home);
  host.uniflo.sessions = [old];
  t.mock.method(host.uniflo, "refresh", async () => {});
  const term = {
    address: "t1", state: "live", cwd: "/work/shell", title: `${name} | repo`, created_ms: now - 10_000,
    status: { app: "codex", state: "idle" }, foreground: { argv: ["codex"], cwd, pid: 7301 },
  };
  host.hc.terminals.set(term.address, term);
  let screen = `  Example model · ${cwd}\n  ← for agents · ? for shortcuts`;
  t.mock.method(host.hc, "snapshotText", async () => screen);
  const sessionOf = (host as unknown as { sessionOf(key: string): Promise<string | null> }).sessionOf.bind(host);

  // A stale terminal title and cwd alone cannot associate a fresh process with older history.
  host.agents = host.collect();
  assert.equal(await sessionOf("device/hc:t1"), null);

  screen = `› Ask Codex to do anything\n\n  Example model · effort · ${cwd} · ${name}\n  ← for agents · ? for shortcuts`;
  // Replace the foreground process, as with a crash and relaunch in the same terminal.
  host.hc.terminals.set(term.address, { ...term, foreground: { ...term.foreground, pid: 7302 } });
  host.agents = host.collect();
  assert.equal(await sessionOf("device/hc:t1"), old.key);
  assert.equal(host.agents[0]?.cwd, cwd);
  const clear = (host as unknown as { handleSessionReset(agent: Agent, command: string, at: number): void }).handleSessionReset.bind(host);
  clear(host.agents[0]!, "/clear", now);
  host.agents = host.collect();
  assert.equal(await sessionOf("device/hc:t1"), null, "the pre-reset footer cannot reattach the cleared conversation");
  host.hc.terminals.set(term.address, { ...term, foreground: { ...term.foreground, pid: 7303 } });
  host.agents = host.collect();
  assert.equal(await sessionOf("device/hc:t1"), old.key, "a replacement process can deliberately reopen the conversation");

  // The same title in the index is ambiguous even when only one candidate is in the root snapshot.
  await writeFile(join(codexHome, "session_index.jsonl"), [ROOT, OTHER]
    .map((id) => JSON.stringify({ id, thread_name: name })).join("\n"));
  host.hc.terminals.set(term.address, { ...term, foreground: { ...term.foreground, pid: 7304 } });
  host.agents = host.collect();
  assert.equal(await sessionOf("device/hc:t1"), null);
});

test("omp corroborates the root lock even when several subagent locks are newer", () => {
  const lock = (id: string) => `/work/repo/.omp/run/session-owners/${id}.lock`;
  const transcript = `/work/repo/.omp/agent/sessions/repo/2026-01-01T12-00-00-000Z_${ROOT}`;
  let fds: Record<string, string> = {
    "49": lock(ROOT), "65": `${transcript}.jsonl`, "71": lock(CHILD), "73": lock(OTHER),
    "89": `${transcript}/2026-01-01T12-00-00-000Z_${OTHER}.jsonl`,
  };
  const hints = new SessionHints("/work/home", {
    platform: "linux", fdCacheTtlMs: 0,
    readdirSync: () => Object.keys(fds),
    readlinkSync: (path) => fds[path.split(/[\\/]/).at(-1)!]!,
    statSync: (path) => ({ mtimeMs: path === lock(ROOT) ? 1 : 2 }),
  });
  assert.equal(hints.fdSession("omp", 7301), ROOT);
  fds = { "73": lock(OTHER) };
  assert.equal(hints.fdSession("omp", 7301), OTHER, "a new root can open its lock before creating the transcript");
});

test("a missing omp hint leaves room for a valid PID root, while a reset and an old PID hit stay isolated", (t) => {
  const u = new UnifloAdapter("http://localhost:9");
  u.asyncTranscriptMeta = true;
  t.mock.method(u as unknown as { get(path: string): Promise<unknown> }, "get", async () => { throw new Error("not indexed"); });
  const a: Agent = { key: "device/hc:t1", localId: "t1", source: "hc", deviceId: "device", harness: "omp", cwd, status: "idle", updatedAt: 0, isShell: false };
  const now = Date.now();
  const born = now - 60_000;
  const current = root("omp", ROOT, { pid: 7301, started_at: born + 1000, updated_at: now - 1000 });
  const next = root("omp", OTHER, { started_at: now + 2000, updated_at: now + 4000 });
  const hints = new Map([[a.key, `omp:${CHILD}`]]);
  const pids = new Map([[a.key, 7301]]);
  const created = new Map([[a.key, born]]);
  u.sessions = [current];
  assert.equal(u.enrich([a], pids, hints, created)[0]?.sessionKey, current.key);
  u.sessions = [next, current];
  const cleared = new Map([[a.key, { at: now, prevSessionKey: current.key }]]);
  assert.equal(u.enrich([a], pids, hints, created, new Map(), undefined, cleared)[0]?.sessionKey, undefined);
  u.sessions = [{ ...current, updated_at: now + 3000 }];
  assert.equal(u.enrich([a], pids, hints, created, new Map(), undefined, cleared)[0]?.sessionKey, undefined,
    "a late write to the cleared root cannot unblock a missing hint");
  u.sessions = [{ ...next, pid: 7301 }, current];
  assert.equal(u.enrich([a], pids, hints, created, new Map(), undefined, cleared)[0]?.sessionKey, next.key);
  u.sessions = [{ ...current, started_at: born - 3_600_000, updated_at: born - 3_500_000 }];
  assert.equal(u.enrich([a], pids, hints, created)[0]?.sessionKey, undefined);
});

test("Antigravity recovery argv selects its root even outside the recent Uniflo list", async (t) => {
  const session = root("antigravity", ROOT);
  const u = new UnifloAdapter("http://localhost:9");
  t.mock.method(u as unknown as { get(path: string): Promise<unknown> }, "get", async () => session);
  const h = new SessionHints("/work/home");
  assert.equal(h.key("antigravity", ["agy", "--conversation", ROOT], 7301), session.key);
  const hint = h.key("antigravity", ["agy", `--conversation=${ROOT}`], 7301);
  assert.equal(hint, session.key);
  const a: Agent = { key: "device/hc:t1", localId: "t1", source: "hc", deviceId: "device", harness: "agy", cwd, status: "idle", updatedAt: 0, isShell: false };
  const hints = new Map([[a.key, hint!]]);
  u.enrich([a], new Map(), hints);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(u.enrich([a], new Map(), hints)[0]?.sessionKey, session.key);
});

test("Codex recovery can find its resume subcommand after global config options", () => {
  const hints = new SessionHints("/work/home");
  const argv = withCodexResumeCwdFlag(["codex", "resume", ROOT]);
  assert.equal(hints.key("codex", argv, 7301), `codex:${ROOT}`);
  assert.equal(extractSessionIdFromArgv(argv), ROOT);
  assert.equal(hints.key("omp", ["omp", `--restore=${ROOT}`], 7301), `omp:${ROOT}`);
});

test("Gemini resolves resume UUIDs even when Uniflo indexes the transcript by filename", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pocket-gemini-session-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const id = "session-2026-01-01T12-00-10000000";
  const source = join(dir, `${id}.jsonl`);
  await writeFile(source, `${JSON.stringify({ sessionId: ROOT })}\n${JSON.stringify({ type: "user", content: "Continue the demo" })}\n`);
  const gemini = root("gemini", id, { source, updated_at: Date.now() - 3_600_000 });
  const u = new UnifloAdapter("http://localhost:9");
  t.mock.method(u as unknown as { get(path: string): Promise<unknown> }, "get", async (path: string) => {
    if (path.endsWith("/resume")) return { supported: false };
    if (path.includes("q=is:sub")) return [];
    if (path.startsWith("/v1/sessions?")) return [gemini];
    if (path === `/v1/sessions/${encodeURIComponent(gemini.key)}`) return gemini;
    throw new Error("not indexed by this identifier");
  });
  const a: Agent = { key: "device/hc:t1", localId: "t1", source: "hc", deviceId: "device", harness: "gemini", cwd, status: "idle", updatedAt: 0, isShell: false };
  const hints = new Map([[a.key, `gemini:${ROOT}`]]);
  const indexed = new Promise<void>((resolve) => { (u as unknown as { onChange: () => void }).onChange = resolve; });
  assert.equal(u.enrich([a], new Map(), hints)[0]?.sessionKey, undefined);
  await indexed;
  assert.equal(u.enrich([a], new Map(), hints)[0]?.sessionKey, gemini.key);
  await u.refresh();
  assert.equal(u.enrich([a], new Map(), hints)[0]?.sessionKey, gemini.key);
  assert.deepEqual(await u.resume(gemini.key), { supported: true, argv: ["gemini", "--resume", ROOT], cwd });
});

test("a live session status can identify a resumed root amid same-directory history", () => {
  const now = Date.now();
  const title = "Continue the animation layout";
  const a: Agent = { key: "device/hc:t1", localId: "t1", source: "hc", deviceId: "device", harness: "antigravity", cwd, status: "idle", updatedAt: 0, isShell: false };
  const resumed = root("antigravity", ROOT, { title, started_at: now - 3_600_000, updated_at: now - 1_800_000 });
  const competing = root("antigravity", OTHER, { title: "Unrelated work", started_at: now - 3_200_000, updated_at: now - 1_600_000 });
  const u = new UnifloAdapter("http://localhost:9");
  u.sessions = [resumed, competing];
  const created = new Map([[a.key, now - 60_000]]);
  const status = new Map([[a.key, title]]);
  assert.equal(u.enrich([a], new Map(), new Map(), created, status)[0]?.sessionKey, resumed.key);
  const sibling = { ...a, localId: "t2", key: "device/hc:t2" };
  status.set(sibling.key, title);
  assert.deepEqual(u.enrich([a, sibling], new Map(), new Map(), new Map([...created, [sibling.key, now - 52_000]]), status)
    .map((agent) => agent.sessionKey), [undefined, undefined]);
  assert.equal(u.enrich([a], new Map(), new Map(), created, status, undefined,
    new Map([[a.key, { at: now, prevSessionKey: resumed.key }]]))[0]?.sessionKey, undefined);
});

test("a short resume hint shared by two roots does not select the first one", () => {
  const u = new UnifloAdapter("http://localhost:9");
  u.sessions = [root("claude", ROOT), root("claude", ROOT.replace(/4$/, "5"))];
  const a: Agent = { key: "device/hc:t1", localId: "t1", source: "hc", deviceId: "device", harness: "claude-code", cwd, status: "idle", updatedAt: 0, isShell: false };
  assert.equal(u.enrich([a], new Map(), new Map([[a.key, `claude:${ROOT.slice(0, 8)}`]]))[0]?.sessionKey, undefined);
});

test("crash recovery forgets the pre-clear session while the new transcript is still unindexed", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pocket-restore-bind-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const term = { address: "t1", pid: 100, created_ms: 42, cwd, state: "live", foreground: { argv: ["codex", "resume", ROOT], pid: 7301 } };
  const terminals = new Map([[term.address, term]]);
  const a: Agent = { key: "device/hc:t1", localId: "t1", source: "hc", deviceId: "device", harness: "codex", cwd, status: "idle", updatedAt: 0, isShell: false };
  const deps: ConstructorParameters<typeof AgentSessionRestorer>[0] = {
    statePath: join(dir, "restore.json"), getTerminals: () => terminals, refreshLiveTerminals: async () => {},
    listAllTerminals: async () => [...terminals.values()], setKeep: async () => {}, sendToTerminal: async () => {},
    snapshotTerminalTail: async () => "", respawnTerminal: async () => ({ space: "", tab: "", terminal: "" }),
    unifloResume: async () => null, installedLaunchers: async () => [], collectAgents: () => [a], log: () => {},
  };
  const restorer = new AgentSessionRestorer(deps);
  t.after(() => restorer.stop());
  restorer.observe(terminals, [{ ...a, sessionKey: `codex:${ROOT}` }]);
  assert.equal(restorer.getEntriesSnapshot().t1?.sessionKey, `codex:${ROOT}`);
  const sessionClearedAt = Date.now();
  restorer.observe(terminals, [{ ...a, sessionClearedAt }]);
  assert.equal(restorer.getEntriesSnapshot().t1?.sessionKey, undefined);
  assert.equal(restorer.getEntriesSnapshot().t1?.sessionId, undefined);
  restorer.stop();
  const restarted = new AgentSessionRestorer(deps);
  t.after(() => restarted.stop());
  restarted.observe(terminals, [a]);
  assert.equal(restarted.getEntriesSnapshot().t1?.sessionKey, undefined, "hostd restart cannot restore the old startup pin");
  restarted.observe(terminals, [{ ...a, sessionKey: `codex:${OTHER}`, sessionClearedAt }]);
  restarted.observe(terminals, [{ ...a, sessionClearedAt }]);
  assert.equal(restarted.getEntriesSnapshot().t1?.sessionKey, `codex:${OTHER}`, "a later transient miss keeps the new session");
});

test("on-demand sessionOf bypasses background Codex screen-hint retryAt cooldown", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "pocket-session-bind-req-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const codexHome = join(home, ".codex");
  await mkdir(codexHome);
  const name = "Requested bypass cooldown test";
  await writeFile(join(codexHome, "session_index.jsonl"), JSON.stringify({ id: ROOT, thread_name: name }) + "\n");
  const now = Date.now();
  const host = new Host({ config: { server: "http://localhost:9", token: "test", deviceId: "device", name: "test" }, log: () => {} });
  t.after(() => host.stop());
  host.sources = ["hc", "uniflo"];
  host.sessionHints = new SessionHints(home);
  host.uniflo.sessions = [root("codex", ROOT, { started_at: now - 3_600_000, updated_at: now - 1_800_000 })];
  t.mock.method(host.uniflo, "refresh", async () => {});
  host.hc.terminals.set("t1", {
    address: "t1", state: "live", cwd, title: `${name} | repo`, created_ms: now - 10_000,
    status: { app: "codex", state: "idle" }, foreground: { argv: ["codex"], cwd, pid: 7309 },
  });
  let ready = false;
  t.mock.method(host.hc, "snapshotText", async () =>
    ready ? `  model · ${cwd} · ${name}\n  ← for agents · ? for shortcuts` : "still booting");

  // First background publish sees an unready screen and arms the 5s retryAt cooldown.
  (host as unknown as { publishNow(): void }).publishNow();
  await new Promise((r) => setTimeout(r, 30));
  ready = true;
  const sessionOf = (host as unknown as { sessionOf(key: string): Promise<string | null> }).sessionOf.bind(host);
  assert.equal(await sessionOf("device/hc:t1"), `codex:${ROOT}`);
});
