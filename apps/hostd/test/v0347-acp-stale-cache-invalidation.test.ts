import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  AcpAssistantRunner, readAcpCatalogDiskCache, writeAcpCatalogDiskCache,
  resolveAcpCatalogCachePath, type AcpHarnessInfo,
} from "../src/acpAssistantRunner.ts";

// Real pipe JSON-RPC: model discovery and a passive prompt have different
// authority. IPC is only a latch; no sleeps, real CLI, or real user config.
const peer = String.raw`
const { createInterface } = require("node:readline");
const [target, details, model] = process.argv.slice(1);
const send = frame => process.stdout.write(JSON.stringify({jsonrpc: "2.0", ...frame}) + "\n");
createInterface({ input: process.stdin }).on("line", line => {
  const { id, method } = JSON.parse(line);
  if (id == null) return;
  if (target === method && details) {
    return send({ id, error: { code: -32603, message: "Internal error", data: { details } } });
  }
  if (method === "initialize") return send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
  if (method === "session/new") {
    const result = { sessionId: "thread", models: { availableModels: model ? [{modelId:model,name:model}] : [] } };
    if (target === "stale-selection") result.models.currentModelId = details;
    if (target !== "hold") return send({id,result});
    process.once("message", () => send({ id, result }));
    return process.send("entered");
  }
  if (method === "session/prompt") {
    send({ method: "session/update", params: {
      sessionId: "thread", update: { sessionUpdate: "agent_message_chunk", content: {type:"text",text:"done"} }
    }});
    return send({ id, result: { stopReason: "end_turn" } });
  }
  send({ id, result: {} });
});
`;
const harness = "antigravity";
const old = "retired";
const current = "newly-listed";
const sensitive = "private-fixture-marker";
type TestMode = { target: string; details?: string; model?: string };
function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "acp-health-"));
  const env = { ...process.env, HERDR_POCKET_HOME: dir };
  const cwd = mkdtempSync(join(dir, "project-"));
  const disk = () => readAcpCatalogDiskCache(harness, env);
  const file = resolveAcpCatalogCachePath(harness, env);
  const reported: AcpHarnessInfo[] = [];
  const runners: AcpAssistantRunner[] = [];
  const mode: TestMode = { target: "", model: old };
  let calls = 0;
  let hold!: (release: () => void) => void;
  const waiting = new Promise<() => void>(resolve => { hold = resolve; });
  function runner() {
    const app = new AcpAssistantRunner({
      harnesses: [{ id: harness, command: "agy", args: ["acp"] }], env,
      limits: { maxProbeConcurrency: 2 }, onCatalogUpdate(info) { reported.push(info); },
      spawn(_cmd, _args, options) {
        calls++;
        const child = spawn(process.execPath, ["-e", peer, mode.target, mode.details ?? "", mode.model ?? ""],
          { ...options, stdio: ["pipe", "pipe", "pipe", "ipc"] });
        child.once("message", () => hold(() => child.send("release")));
        assert.ok(child.stdin && child.stdout && child.stderr);
        return child as ChildProcessWithoutNullStreams;
      },
    });
    runners.push(app);
    return app;
  }
  t.after(async () => {
    await Promise.all(runners.map(app => app.close()));
    rmSync(dir, {recursive:true, force:true});
  });
  writeAcpCatalogDiskCache(harness, {models: [{id:old}], supportsEffort: true}, env);
  return {dir,cwd,file,disk,mode,app:runner(),runner,reported,waiting,count:()=>calls};
}

for (const [target, message, expected] of [
  ["initialize", "auth_required", "auth_required"],
  ["session/new", "OAuth refresh failed", "auth_required"],
  ["session/new", "Token has been expired or revoked", "auth_required"],
  ["session/new", "No model selected. Use /login", "auth_required"],
  ["session/new", "No model selected.", "unavailable"],
  ["session/new", "Insufficient quota", "quota_exhausted"],
  ["session/new", "429 额度已用尽", "quota_exhausted"],
  ["session/new", "", "unavailable"],
  ["stale-selection", old, "unavailable"],
] as const) {
  test("authoritative live discovery supersedes disk and every cwd: " + (message || "empty"), async t => {
    const f = setup(t);
    const seeded = await f.app.probeHarness(harness,{cwd:f.dir,refresh:true});
    assert.equal(seeded?.models?.[0]?.id, old);
    f.mode.target = target;
    f.mode.model = undefined;
    f.mode.details = !message || target === "stale-selection" ? message : message + " " + sensitive;
    const attempted = await f.app.probeHarness(harness, { cwd:f.cwd, refresh:true });
    assert.deepEqual(attempted?.models, []);
    assert.equal(attempted?.health, expected);
    assert.equal(attempted?.available, false);
    assert.equal(f.disk(),null);
    assert.equal(f.reported.at(-1)?.health, expected);
    assert.ok(!JSON.stringify([attempted, f.reported, readFileSync(f.file,"utf8")]).includes(sensitive));
    const before = f.count();
    const reboot = f.runner();
    for (const app of [f.app, reboot]) {
      for (const cwd of [f.dir, f.cwd]) {
        const fast = await app.probeHarness(harness, {cwd, fastScan:true, staleWhileRevalidate:true});
        assert.equal(fast?.health,expected);
        assert.deepEqual(fast?.models,[]);
      }
    }
    assert.equal(f.count(),before,"do not spawn repeatedly while a fresh negative is in force");
    f.mode.target = "";
    f.mode.model = current;
    const ready = await reboot.probeHarness(harness,{ cwd: f.dir, refresh:true });
    assert.equal(ready?.health,"healthy");
    assert.equal(ready?.authRequired,undefined);
    assert.deepEqual(f.disk()?.models.map(m=>m.id),[current]);
  });
}

test("a held success cannot resurrect the catalog after a newer refusal in a different cwd", async t => {
  const f = setup(t);
  f.mode.target = "hold";
  const older = f.app.probeHarness(harness, {cwd:f.dir,refresh:true});
  const release = await f.waiting;
  try {
    f.mode.target = "session/new";
    f.mode.details = "auth_required";
    await f.app.probeHarness(harness,{cwd:f.cwd,refresh:true});
  } finally { release(); }
  const late = await older;
  assert.equal(late?.health,"auth_required");
  assert.deepEqual(late?.models,[]);
  assert.equal(f.disk(),null);
  assert.ok(!f.reported.some(x=>x.models?.length));
});

test("quota refusal in a real turn retires even passively absorbed models, not merely one cwd", async t => {
  const f = setup(t);
  f.mode.target = "session/prompt";
  f.mode.details = "quota exhausted";
  const turn = await f.app.runPromptWithFallback({ cwd:f.dir,harness,sessionKey:"assistant:main",prompt:"hello" });
  assert.equal(turn.ok,false);
  const scan = await f.app.probeHarness(harness,{cwd:f.cwd,fastScan:true});
  assert.equal(scan?.health,"quota_exhausted");
  assert.deepEqual(scan?.models,[]);
  assert.equal(f.disk(),null);
});

test("a failed transport is not a directory verdict, and a cache link is never followed", async t => {
  const f = setup(t);
  f.mode.target = "initialize";
  f.mode.details = "temporary startup error";
  const transient = await f.app.probeHarness(harness,{cwd:f.cwd,refresh:true});
  assert.equal(transient?.probeStatus,"error");
  assert.equal(f.disk()?.models[0]?.id, old);
  const fast = await f.app.probeHarness(harness,{cwd:f.dir,fastScan:true});
  assert.equal(fast?.models?.[0]?.id, old);
  assert.notEqual(fast?.health, "healthy");
  if (process.platform === "win32") return; // symlink privilege is not available on all runners
  const outside = join(f.dir, "unrelated");
  writeFileSync(outside, sensitive);
  unlinkSync(f.file);
  symlinkSync(outside,f.file);
  f.mode.details = "auth_required";
  const refusal = await f.app.probeHarness(harness,{cwd:f.dir,refresh:true});
  assert.equal(refusal?.health,"auth_required");
  assert.equal(readFileSync(outside,"utf8"),sensitive);
});
