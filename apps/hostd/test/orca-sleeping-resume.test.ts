import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildOrcaResumeRecipe, planClickToResume, SleepingSessionRegistry,
  type OrcaResumeRecipe, type SleepingSession,
} from "../src/orcaSleepingResume.ts";

const session: SleepingSession = {
  projectId: "one", id: "pane", harness: "codex", sessionId: "thread-a", cwd: "/work tree",
  title: "Existing thread", history: [{ role: "assistant", text: "old reply" }],
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

test("each native launcher targets the saved session using argv, including an OMP transcript path", () => {
  for (const [harness, flag] of Object.entries({ claude: "--resume", codex: "resume", omp: "-r", opencode: "-s", gemini: "--resume" })) {
    const recipe = buildOrcaResumeRecipe({ ...session, harness });
    assert.ok(recipe?.kind === "cli");
    assert.equal(recipe.command, harness);
    assert.deepEqual(recipe.args, [flag, session.sessionId]);
    assert.equal(recipe.cwd, session.cwd);
  }
  const file = "/saved threads/a b.jsonl";
  const recipe = buildOrcaResumeRecipe({ ...session, harness: "omp", ompResumeFilePath: file });
  assert.ok(recipe?.kind === "cli");
  assert.deepEqual(recipe.args, ["-r", file]);
});

test("preserve the exact recorded command and provider cwd without interpolating shell text", () => {
  const resumeArgv = ["C:\\Program Files\\codex.exe", "--profile", "work", "resume", "thread-a", "--model", "vendor/model"];
  const recipe = buildOrcaResumeRecipe({ ...session, providerCwd: "C:\\source files", resumeArgv });
  assert.ok(recipe?.kind === "cli");
  assert.deepEqual([recipe.command, ...recipe.args], resumeArgv);
  assert.equal(recipe.cwd, "C:\\source files");
  resumeArgv[2] = "changed";
  assert.equal(recipe.args[1], "work");
  const claude = buildOrcaResumeRecipe({ ...session, harness: "claude", resumeArgv: ["claude", "-r", "thread-a", "--effort", "high"] });
  assert.ok(claude?.kind === "cli");
  assert.deepEqual(claude.args, ["-r", "thread-a", "--effort", "high"]);
});

test("invalid or ambiguous launch evidence is history-only and never silently starts a new session", () => {
  const corrupt: Partial<SleepingSession>[] = [
    { harness: "unknown" }, { harness: "constructor" }, { sessionId: "" }, { sessionId: "--last" },
    { cwd: "relative" }, { providerCwd: "/bad\npath" }, { sessionId: "a\0b" }, { id: "" }, { projectId: "" },
    { resumeArgv: [] }, { resumeArgv: ["sh", "-c", "codex resume thread-a"] },
    { resumeArgv: ["claude", "--resume", "thread-a"] }, { resumeArgv: ["codex", "resume", "wrong"] },
    { resumeArgv: ["codex", "resume", "thread-a", "resume", "thread-a"] },
    { resumeArgv: ["codex", "resume", "thread-a", "--yolo"] }, { resumeArgv: ["codex", "resume", "thread-a", "extra prompt"] },
    { resumeArgv: ["codex", "--model", "resume", "thread-a"] }, { resumeArgv: ["./codex", "resume", "thread-a"] },
    { harness: "gemini", sessionId: "latest" }, { harness: "omp", ompResumeFilePath: "../file" },
    { transport: "acp", resumeArgv: ["codex", "resume", "thread-a"] },
  ];
  for (const bad of corrupt) {
    const input = { ...session, ...bad };
    assert.equal(buildOrcaResumeRecipe(input), null, JSON.stringify(bad));
    assert.equal(planClickToResume(input).action, "unavailable");
    assert.equal(planClickToResume(input, "history").action, "history");
  }
});

test("ACP wake preserves opaque IDs, model options and per-project session keys", () => {
  const acp = { ...session, harness: "local-adapter", transport: "acp" as const, sessionId: "provider:id/1", model: "x:y", effort: "high", mode: "plan" };
  const recipe = buildOrcaResumeRecipe(acp);
  assert.ok(recipe?.kind === "acp");
  assert.equal(recipe.method, "session/load");
  assert.equal(recipe.sessionId, acp.sessionId);
  assert.equal(recipe.harness, acp.harness);
  assert.equal(recipe.model, acp.model);
  assert.equal(recipe.effort, acp.effort);
  assert.equal(recipe.mode, acp.mode);
  const other = buildOrcaResumeRecipe({ ...acp, projectId: "two" });
  assert.ok(other?.kind === "acp");
  assert.notEqual(other.sessionKey, recipe.sessionKey);
  assert.equal(planClickToResume(acp, "send").action, "resume");
});

test("list and history never launch anything, live handles are not serialized, exited sessions survive restart", async () => {
  let launches = 0;
  const wake = async () => ({ handle: ++launches });
  const registry = new SleepingSessionRegistry({ wake });
  const other = { ...session, projectId: "two", state: "exited" as const };
  registry.upsert(session);
  registry.upsert(other);
  assert.deepEqual(registry.projects(), ["one", "two"]);
  assert.equal(registry.list("one").length, 1);
  assert.equal(registry.list().length, 2);
  assert.equal("history" in registry.list()[0]!, false);
  assert.equal(registry.plan(other, "history").action, "history");
  const history = registry.history(session)!;
  assert.deepEqual(history, session.history);
  history[0]!.text = "mutated";
  assert.deepEqual(registry.history(session), session.history);
  assert.equal(launches, 0);
  const first = await registry.wake(session);
  assert.ok(first.ok);
  assert.equal(registry.plan(session).action, "reuse");
  assert.equal(registry.get(other)?.state, "exited");
  const snapshot = JSON.stringify(registry.snapshot());
  assert.doesNotMatch(snapshot, /handle|running|waking/);
  const reboot = new SleepingSessionRegistry({ wake }, JSON.parse(snapshot));
  assert.equal(reboot.get(session)?.state, "sleeping");
  assert.equal(reboot.get(other)?.state, "exited");
  assert.deepEqual(reboot.history(other), session.history);
  assert.equal(launches, 1);
  assert.equal((await reboot.wake(other, "send")).ok, true);
  assert.equal(launches, 2);
  assert.equal(registry.markExited(session, first.handle), true);
  assert.equal(registry.get(session)?.state, "exited");
  assert.deepEqual(registry.history(session), session.history);
  assert.equal(registry.remove(other), true);
  assert.deepEqual(registry.projects(), ["one"]);
  assert.equal((await registry.wake(other)).ok, false);
});

test("2,048 clicks and sends share one launch, delimiter collisions in project and pane IDs stay independent", async () => {
  const starts: OrcaResumeRecipe[] = [];
  const ready = deferred<string>();
  const registry = new SleepingSessionRegistry({ wake: async (recipe) => { starts.push(recipe); return ready.promise; } });
  const a = { ...session, projectId: "a:b", id: "c" };
  const b = { ...session, projectId: "a", id: "b:c", sessionId: "thread-b" };
  registry.upsert(a);
  registry.upsert(b);
  const calls = Array.from({ length: 2048 }, (_, i) => registry.wake(a, i % 2 ? "click" : "send"));
  assert.ok(calls.every((call) => call === calls[0]));
  assert.equal(registry.plan(a).action, "join");
  const other = registry.wake(b);
  assert.notEqual(other, calls[0]);
  ready.resolve("live");
  const results = await Promise.all([...calls, other]);
  assert.ok(results.every((r) => r.ok && r.handle === "live"));
  assert.deepEqual(starts.map((recipe) => recipe.sessionId), ["thread-a", "thread-b"]);
  const reuse = await registry.wake(a);
  assert.ok(reuse.ok && reuse.reused);
  assert.equal(starts.length, 2);
});

test("a rejected start gives a safe retry hint and leaves history intact", async () => {
  let count = 0;
  const registry = new SleepingSessionRegistry({ wake: () => {
    if (++count === 1) throw new Error("private launcher detail");
    return Promise.resolve("live");
  } }, [session]);
  const failed = await registry.wake(session);
  assert.ok(!failed.ok && failed.reason === "launch_failed" && failed.hint.length > 0);
  assert.doesNotMatch(JSON.stringify(failed), /private/);
  assert.equal(registry.get(session)?.state, "failed");
  assert.deepEqual(registry.history(session), session.history);
  assert.equal((await registry.wake(session)).ok, true);
  assert.equal(count, 2);
});

test("replacing a pane cancels the old launch, releases a late handle and ignores a stale exit", async () => {
  const late = deferred<string>();
  const started = deferred<AbortSignal>();
  const released: string[] = [];
  const registry = new SleepingSessionRegistry({
    wake: async (recipe, signal) => {
      if (recipe.sessionId === "new") return "current";
      started.resolve(signal);
      return late.promise;
    },
    release: (handle) => { released.push(handle); },
  }, [session]);
  const stale = registry.wake(session);
  const signal = await started.promise;
  registry.upsert({ ...session, sessionId: "new" });
  assert.equal(signal.aborted, true);
  const result = await stale;
  assert.ok(!result.ok && result.reason === "superseded");
  assert.equal((await registry.wake(session)).ok, true);
  late.resolve("old");
  await new Promise<void>((done) => setImmediate(done));
  assert.deepEqual(released, ["old"]);
  assert.equal(registry.markExited(session, "old"), false);
  assert.equal(registry.get(session)?.state, "running");
  assert.equal(registry.markSleeping(session, "current"), true);
  assert.equal(registry.get(session)?.state, "sleeping");
});

test("a hanging wake is bounded, concurrent starts are capped and disposal settles waiters", async () => {
  const other = { ...session, id: "other" };
  const registry = new SleepingSessionRegistry({
    wake: () => new Promise<string>(() => {}), wakeTimeoutMs: 40, maxConcurrent: 1,
  }, [session, other]);
  const hung = registry.wake(session);
  const blocked = await registry.wake(other);
  assert.ok(!blocked.ok && blocked.reason === "busy");
  const timed = await hung;
  assert.ok(!timed.ok && timed.reason === "timeout");
  const retry = registry.wake(other);
  registry.dispose();
  const stopped = await retry;
  assert.ok(!stopped.ok && stopped.reason === "superseded");
  assert.equal((await registry.wake(session)).ok, false);
});

test("a history refresh cannot detach an in-flight or live session and cause a duplicate launch", async () => {
  const ready = deferred<string>();
  let launches = 0;
  const registry = new SleepingSessionRegistry({ wake: async () => { launches++; return ready.promise; } }, [session]);
  const first = registry.wake(session);
  registry.upsert({ ...session, history: [{ role: "assistant", text: "new preview" }] });
  const second = registry.wake(session, "send");
  ready.resolve("attached");
  await Promise.all([first, second]);
  assert.equal(first, second);
  assert.equal(registry.history(session)?.[0]?.text, "new preview");
  registry.upsert({ ...session, title: "renamed" });
  assert.equal(registry.get(session)?.title, "renamed");
  const third = await registry.wake(session);
  assert.ok(third.ok && third.reused);
  assert.equal(launches, 1);
});

test("externally attached handles win the wake race and are never reaped as orphans", async () => {
  const ready = deferred<string>();
  const started = deferred<boolean>();
  const released: string[] = [];
  const registry = new SleepingSessionRegistry({
    wake: async () => { started.resolve(true); return ready.promise; }, release: (id) => { released.push(id); },
  }, [session]);
  const first = registry.wake(session);
  await started.promise;
  assert.equal(registry.markRunning(session, "attached"), true);
  ready.resolve("attached");
  await first;
  await new Promise<void>((done) => setImmediate(done));
  assert.deepEqual(released, []);
  assert.equal(registry.plan(session).action, "reuse");
});
