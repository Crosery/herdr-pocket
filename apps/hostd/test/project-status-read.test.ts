import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { agentKey, type Agent, type HerdrDocSpace } from "@herdr-pocket/protocol";
import { ownerHost } from "./ownerOperationsHarness.ts";

function fixture(t: TestContext) {
  const f = ownerHost(t, { readOnly: true });
  const { host, base, deviceId, rpc } = f;
  const root = join(base, "work");
  const other = join(base, "other");
  for (const folder of [root, other]) mkdirSync(folder);
  const secret = randomUUID();
  const agent = (cwd: string, status: Agent["status"]): Agent => {
    const localId = randomUUID();
    return { key: agentKey(deviceId, "hc", localId), deviceId, source: "hc", localId, harness: "codex",
      status, cwd, title: secret, isShell: false, statusNote: secret, sessionKey: randomUUID(), updatedAt: Date.now() };
  };
  const first = agent(root, "working");
  const second = agent(root, "blocked");
  const otherAgent = agent(other, "done");
  const elsewhere = agent(root, "done");
  const shell = { ...agent(root, "idle"), isShell: true };
  const dormant = { ...agent(root, "done"), dormant: true };
  host.agents = [first, second, otherAgent, elsewhere, shell, dormant];
  host.hc.listAll = async () => host.agents.map(a => ({
    address: a.localId, cwd: a.cwd, state: a.dormant ? "finished" : "live",
    argv: [a.isShell ? "sh" : a.harness], status: a.isShell ? null : { state: a.status, app: a.harness },
  }));
  function space(folder: string, agents: Agent[]): HerdrDocSpace {
    return { id: randomUUID(), name: "同名项目", folder, tabs: agents.map(a => ({
      id: randomUUID(), name: "任务", root: { id: randomUUID(), type: "block", content: { terminal: a.localId } },
    })) };
  }
  const selected = space(root, [first, first, second, otherAgent, dormant, shell]);
  const otherSpace = space(other, [elsewhere]);
  const spaces = [selected, otherSpace];
  const doc = { value: { spaces }, version: 1 };
  host.hc.docGet = async name => {
    assert.equal(name, "herdr-app");
    return doc;
  };
  const target = { spaceId: selected.id, repoPath: root };
  const read = () => rpc("relay", "workspace.projectStatus", target);
  function git(...args: string[]) {
    return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", windowsHide: true }).trim();
  }
  return { ...f, root, other, first, second, elsewhere, secret, selected, spaces, doc, target, read, git };
}

test("relay project read: one real isolated worktree, exact space members, no index write or private payload", async t => {
  const f = fixture(t);
  const { root, git, read, second, secret } = f;
  git("init", "-q");
  const name = "tracked.md";
  writeFileSync(join(root, name), "first\n");
  git("add", "--", name);
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@pocket.example.com", "-c", "commit.gpgSign=false", "commit", "-qm", secret);
  writeFileSync(join(root, name), "second\n");
  const privateName = secret + ".txt";
  writeFileSync(join(root, privateName), randomUUID());
  git("add", "--", privateName);
  const before = readFileSync(join(root, ".git", "index"));
  const answer = await read();
  assert.equal(answer.state, "checked");
  assert.deepEqual(answer.sessions, { working: 1, blocked: 1, done: 0, idle: 0, unknown: 0 });
  assert.deepEqual(answer.git, { state: "checked", staged: 1, unstaged: 1, conflicts: 0, head: git("rev-parse", "HEAD") });
  assert.deepEqual(readFileSync(join(root, ".git", "index")), before);
  assert.ok(!JSON.stringify([answer, f.logs]).includes(secret) && !JSON.stringify([answer, f.logs]).includes(root));
  second.status = "done";
  git("add", "--", name);
  const updated = await read();
  assert.ok(updated.state === "checked" && updated.git.state === "checked");
  assert.equal(updated.sessions.blocked, 0);
  assert.equal(updated.sessions.done, 1);
  assert.equal(updated.git.staged, 2);
  assert.equal(updated.git.unstaged, 0);
  assert.deepEqual(f.unsafe, []);
});

test("an explicitly bound agent reads only itself, never the project guessed from a name or parent folder", async t => {
  const f = fixture(t);
  const selected = await f.rpc("relay", "workspace.projectStatus", { agent: f.first.key, repoPath: f.root });
  assert.equal(selected.state, "checked");
  assert.deepEqual(selected.sessions, { working: 1, blocked: 0, idle: 0, done: 0, unknown: 0 });
  assert.deepEqual(selected.git, { state: "not_repository" });
  const nested = join(f.root, "nested");
  mkdirSync(nested);
  f.git("init", "-q", nested);
  const parent = await f.read();
  assert.ok(parent.state === "checked" && parent.git.state === "not_repository");
  f.first.cwd = nested;
  const stale = await f.rpc("relay", "workspace.projectStatus", { agent: f.first.key, repoPath: f.root });
  assert.equal(stale.state, "unavailable");
});

test("a conflicting id, moved terminal or other device cannot widen project scope", async t => {
  const f = fixture(t);
  await assert.rejects(f.rpc(f.owner.id, "workspace.projectStatus", f.target), { code: "forbidden" });
  await assert.rejects(f.rpc(f.peer.id, "workspace.projectStatus", f.target), { code: "forbidden" });
  for (const change of [
    { repoPath: f.other }, { agent: f.elsewhere.key }, { agent: f.first.localId },
    { agent: agentKey(randomUUID(), "hc", f.first.localId) }, { spaceId: f.selected.name }, { spaceId: "" },
  ]) {
    const result = await f.rpc("relay", "workspace.projectStatus", { ...f.target, ...change });
    assert.equal(result.state, "unavailable", JSON.stringify(change));
  }
  f.spaces.push({ ...f.selected });
  assert.equal((await f.read()).state, "unavailable");
  assert.deepEqual(f.unsafe, []);
});

test("document, directory or agent ownership replacement during the read invalidates the whole snapshot", async t => {
  for (const source of ["revision", "directory", "agent"] as const) {
    const f = fixture(t);
    let calls = 0;
    f.host.hc.docGet = async () => {
      if (++calls === 2) {
        if (source === "revision") f.doc.version++;
        else if (source === "agent") f.first.sessionKey = randomUUID();
        else { renameSync(f.root, f.root + "-moved"); mkdirSync(f.root); }
      }
      return structuredClone(f.doc);
    };
    const answer = await f.read();
    assert.equal(answer.state, "unavailable", source);
    assert.equal(calls, 2);
  }
});

test("repositories with custom filters or a private path are not automatically probed", async t => {
  const f = fixture(t);
  f.git("init", "-q");
  f.git("config", "filter.example.clean", "not-a-command");
  const answer = await f.read();
  assert.ok(answer.state === "checked" && answer.git.state === "unavailable");
  f.host.privateDirs.push(f.root);
  assert.equal((await f.read()).state, "unavailable");
});

test("project reads count all untracked files even when the local UI hides untracked folders", async t => {
  const f = fixture(t);
  f.git("init", "-q");
  f.git("config", "status.showUntrackedFiles", "no");
  const dir = join(f.root, "components");
  mkdirSync(dir);
  const files = ["bar.ts", "detail.ts"];
  for (const name of files) writeFileSync(join(dir, name), f.secret);
  const reply = await f.read();
  assert.equal(reply.state, "checked");
  assert.equal(reply.git.state, "checked");
  assert.equal(reply.git.unstaged, files.length);
  assert.ok(!JSON.stringify(reply).includes("bar.ts"));
});

test("linked checkout evidence comes from the selected tree; aliased metadata cannot authorise the read", async t => {
  const f = fixture(t);
  const main = join(f.base, "source");
  f.git("init", "-q", main);
  f.git("-C", main, "-c", "user.name=Fixture", "-c", "user.email=fixture@pocket.example.com",
    "-c", "commit.gpgSign=false", "commit", "--allow-empty", "-qm", "fixture");
  f.git("-C", main, "worktree", "add", "-q", "--detach", f.root);
  writeFileSync(join(main, "not-this-tree.txt"), f.secret);
  const reply = await f.read();
  assert.equal(reply.state, "checked");
  assert.deepEqual(reply.git, { state: "checked", head: f.git("rev-parse", "HEAD"), staged: 0, unstaged: 0, conflicts: 0 });
  const metadata = f.git("rev-parse", "--absolute-git-dir");
  const pointer = join(metadata, "commondir");
  // A second hard link is an alias, not a legitimate reciprocal worktree pointer.
  linkSync(pointer, join(main, "pointer-copy"));
  const refused = await f.read();
  assert.ok(refused.state === "checked" && refused.git.state === "unavailable");
});

test("aliased Git configuration is not consulted in a background read", async t => {
  const f = fixture(t);
  f.git("init", "-q");
  linkSync(join(f.root, ".git", "config"), join(f.other, "copy"));
  const answer = await f.read();
  assert.ok(answer.state === "checked" && answer.git.state === "unavailable");
});

test("a picker name is only a live precondition: ambiguous or renamed spaces cannot bind new assistants", async t => {
  const f = fixture(t);
  const params = { ...f.target, spaceName: f.selected.name };
  const byPickedName = () => f.rpc("relay", "workspace.projectStatus", params);
  assert.equal((await byPickedName()).state, "unavailable");
  f.spaces[1]!.name = randomUUID();
  assert.equal((await byPickedName()).state, "checked");
  f.selected.name = randomUUID();
  assert.equal((await byPickedName()).state, "unavailable");
  assert.equal((await f.read()).state, "checked", "existing id + folder are still valid after a rename");
});
