import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, renameSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, parse, sep } from "node:path";
import { test, type TestContext } from "node:test";
import type { DiscoverImportableRequest, HerdrDoc, ImportSpacesRequest, WorkspaceImportPlan } from "@herdr-pocket/protocol";
import { seeded } from "../../../tests/_seed.ts";
import { HcAdapter } from "../src/hc.ts";
import { IMPORT_REVIEW_MS, IMPORT_UNDO_MS } from "../src/workspaceImport.ts";
import { deferred, ownerHost } from "./ownerOperationsHarness.ts";

function fixture(t: TestContext) {
  const h = ownerHost(t);
  const { host, owner, rpc, base } = h;
  const folder = (...parts: string[]) => {
    const path = join(base, ...parts);
    mkdirSync(path, { recursive: true });
    return path;
  };
  const root = folder("projects");
  const archivePath = join(root, "workspaces.json");
  const state = {
    version: 1,
    doc: { spaces: [], custom: { keep: true } } as HerdrDoc,
    writes: 0, reads: 0,
    beforeWrite: () => {}, afterWrite: () => {},
  };
  host.hc.docGet = async name => {
    assert.equal(name, "herdr-app");
    state.reads++;
    return { value: structuredClone(state.doc), version: state.version };
  };
  host.hc.docSetCas = async (name, value, version) => {
    assert.equal(name, "herdr-app");
    state.writes++;
    state.beforeWrite();
    if (state.version !== version) return { ok: false, conflict: true, version: state.version };
    state.doc = structuredClone(value) as HerdrDoc;
    state.version++;
    state.afterWrite();
    return { ok: true, version: state.version };
  };
  host.hc.docSet = async () => { h.unsafe.push("unconditional write"); return null; };
  host.herdr.createWorkspace = async () => { h.unsafe.push("mirror"); throw new Error("no mirror"); };
  host.app.create = async () => { h.unsafe.push("launch"); throw new Error("no launcher"); };
  const archive = (props: Record<string, unknown>) => {
    const value = { repos: [], projects: [], projectGroups: [], folderWorkspaces: [], worktreeMeta: {}, ...props };
    writeFileSync(archivePath, JSON.stringify(value));
  };
  const preview = (params: DiscoverImportableRequest = { archivePath }) => rpc(owner.id, "workspace.discoverImportable", params);
  const select = (plan: WorkspaceImportPlan): ImportSpacesRequest =>
    ({ planId: plan.planId, candidateIds: plan.candidates.map(c => c.candidateId) });
  const commit = (params: ImportSpacesRequest) => rpc(owner.id, "workspace.importSpaces", params);
  const undo = (importId: string) => rpc(owner.id, "workspace.undoImport", { importId });
  t.after(() => assert.deepEqual(h.unsafe, []));
  return { ...h, folder, root, state, archivePath, archive, preview, select, commit, undo };
}

test("preview imports only explicit metadata, resolves conflicts by folder, and writes one empty-space CAS", async t => {
  const h = fixture(t);
  const alpha = h.folder("projects", "alpha");
  const beta = h.folder("projects", "beta");
  const gamma = h.folder("projects", "gamma");
  const existing = { id: randomUUID(), name: "Beta", folder: alpha, tabs: [], pinned: true };
  h.state.doc.spaces.push(existing);
  h.state.doc.activeSpaceId = existing.id;
  const privateText = randomUUID();
  h.archive({
    repos: [{ id: "repo-a", path: alpha }, { id: "repo-b", path: beta, name: "Beta", startupCommand: privateText }],
    projects: [{ id: "project-b", repoId: "repo-b", name: "Beta", groupId: "team" }],
    projectGroups: [{ id: "team", name: "Team" }],
    folderWorkspaces: [{ folder: gamma, name: "Gamma", tabs: [{ command: privateText }], env: { privateText } }],
    worktreeMeta: { unused: { branch: privateText } }, settings: { workspaceDir: h.root, secret: privateText },
  });
  const bytes = readFileSync(h.archivePath);
  const mtime = statSync(h.archivePath).mtimeMs;
  assert.equal(h.hello()?.workspaceImport, true);
  const plan = await h.preview();
  assert.equal(plan.sourceKind, "archive");
  assert.equal(plan.candidates.length, 3);
  assert.equal(h.state.writes, 0);
  const find = (folder: string) => plan.candidates.find(c => c.folder === folder)!;
  assert.equal(find(alpha).existingSpaceId, existing.id);
  assert.equal(find(alpha).conflict, "same_folder");
  assert.equal(find(beta).conflict, "same_name_diff_folder");
  assert.equal(find(beta).groupName, "Team");
  assert.equal(find(gamma).conflict, "none");
  assert.ok(!JSON.stringify(plan).includes(privateText));
  const request = { ...h.select(plan), renames: { [find(beta).candidateId]: "Beta reviewed" } };
  const [first, second] = await Promise.all([h.commit(request), h.commit(structuredClone(request))]);
  assert.deepEqual(first, second);
  assert.deepEqual(await h.commit(request), first);
  assert.equal(h.state.writes, 1);
  assert.deepEqual(first.skipped, [{ candidateId: find(alpha).candidateId, reason: "same_folder" }]);
  assert.equal(first.created.length, 2);
  assert.equal(first.created.find(c => c.folder === beta)?.name, "Beta reviewed");
  assert.equal(first.created.find(c => c.folder === beta)?.groupName, "Team");
  assert.deepEqual(h.state.doc, {
    custom: { keep: true }, activeSpaceId: existing.id, spaces: [existing,
      ...first.created.map(c => ({ id: c.spaceId, name: c.name, folder: c.folder, tabs: [] }))],
  });
  assert.deepEqual(readFileSync(h.archivePath), bytes);
  assert.equal(statSync(h.archivePath).mtimeMs, mtime);
  assert.ok(!JSON.stringify([h.state.doc, h.logs]).includes(privateText));
  await assert.rejects(h.commit({ ...request, renames: {} }), { code: "conflict" });
  const fresh = await h.preview();
  assert.ok(fresh.candidates.every(c => c.conflict === "same_folder"));
  const again = await h.commit(h.select(fresh));
  assert.deepEqual(again.created, []);
  assert.equal(h.state.writes, 1);
});

test("empty structural archive is honest; directory discovery is shallow and never follows a worktree pointer", async t => {
  const h = fixture(t);
  h.archive({ settings: { workspaceDir: h.root } });
  assert.deepEqual((await h.preview()).candidates, []);
  const main = h.folder("projects", "main");
  const tree = h.folder("projects", "feature");
  h.folder("projects", "main", ".git");
  h.folder("projects", "main", "deep", ".git");
  h.folder("projects", "node_modules", ".git");
  writeFileSync(join(tree, ".git"), "gitdir: " + h.folder("outside"));
  const plan = await h.preview({ roots: [h.root, main] });
  assert.equal(plan.sourceKind, "directory");
  assert.deepEqual(plan.candidates.map(c => c.folder).sort(), [main, tree].sort());
  const { created } = await h.commit(h.select(plan));
  assert.equal(new Set(created.map(s => s.spaceId)).size, 2);
  assert.deepEqual(h.state.doc.spaces.map(s => s.tabs), [[], []]);
  assert.equal((await h.preview({ roots: [h.folder("notes")] })).candidates.length, 1);
});

test("invalid requests, symlinks, hardlinks, private or escaping paths never yield a plan", async t => {
  const h = fixture(t);
  const good = h.folder("projects", "project");
  const external = h.folder("external");
  const ssh = h.folder("projects", ".ssh");
  const nested = h.folder("projects", ".agents", "profile", "credentials");
  h.archive({ repos: [{ path: good }] });
  const alias = join(h.root, "alias");
  symlinkSync(external, alias, "junction");
  const link = join(h.root, "alias.json");
  symlinkSync(h.archivePath, link, "file");
  const privateFolder = h.folder("private");
  for (const params of [
    {}, { roots: [] }, { roots: [homedir()] }, { roots: [parse(good).root] }, { roots: [privateFolder] },
    { roots: ["relative"] }, { roots: [ssh] }, { roots: [nested] }, { roots: [alias] },
    { roots: [good + sep + ".."] }, { roots: [good + "\n"] }, { roots: [good], execute: true },
    { archivePath: link }, { archivePath: h.root }, { archivePath: "" }, { archivePath: h.archivePath, roots: ["~"] },
  ]) await assert.rejects(h.preview(params), { code: /^(bad_request|forbidden)$/ });
  const hard = join(h.root, "other.json");
  linkSync(h.archivePath, hard);
  await assert.rejects(h.preview({ archivePath: hard }), { code: "forbidden" });
  assert.equal(h.state.writes, 0);
});

test("archive contents cannot grant additional roots, override identity or bypass format and resource bounds", async t => {
  const h = fixture(t);
  const good = h.folder("projects", "good");
  const external = h.folder("external");
  const alias = join(h.root, "alias");
  symlinkSync(external, alias, "junction");
  for (const path of [external, alias, join(alias, "nested"), "../external", "../projects/good", join(h.root, ".ssh")]) {
    h.archive({ repos: [{ path }], settings: { workspaceDir: external } });
    await assert.rejects(h.preview(), { code: /^(bad_request|forbidden)$/ });
  }
  h.archive({ repos: [{ path: external }] });
  assert.equal((await h.preview({ archivePath: h.archivePath, roots: [external] })).candidates[0]?.folder, external);
  for (const value of [
    "[]", "{}", '{"repos":{}}', JSON.stringify({ repos: [], projects: "bad" }), Buffer.from([0xff, 0xfe]),
    JSON.stringify({ repos: [{ path: good }], projects: [], nested: JSON.parse("[".repeat(128) + "0" + "]".repeat(128)) }),
    JSON.stringify({ repos: [], folderWorkspaces: Array.from({ length: 4096 }, () => ({ path: good })) }),
  ]) {
    writeFileSync(h.archivePath, value);
    await assert.rejects(h.preview(), { code: "bad_request" });
  }
  truncateSync(h.archivePath, 16 * 1024 * 1024); // sparse oversize archive
  await assert.rejects(h.preview(), { code: "bad_request" });
  assert.equal(h.state.writes, 0);
});

test("owner, selection, rename, source and document generations are rechecked before any import", async t => {
  const h = fixture(t);
  const path = h.folder("projects", "source");
  h.archive({ repos: [{ path }] });
  const p = h.select(await h.preview());
  for (const from of [h.peer.id, "relay"]) {
    await assert.rejects(h.rpc(from, "workspace.discoverImportable", { archivePath: h.archivePath }), { code: "forbidden" });
  }
  await assert.rejects(h.rpc(h.second.id, "workspace.importSpaces", p), { code: "not_found" });
  for (const patch of [
    { candidateIds: [] }, { candidateIds: [...p.candidateIds, ...p.candidateIds] }, { candidateIds: [randomUUID()] },
    { renames: { [randomUUID()]: "unknown" } }, { renames: { [p.candidateIds[0]!]: "../other" } },
    { renames: { [p.candidateIds[0]!]: "" } }, { folder: path }, { trust: true },
  ]) await assert.rejects(h.commit({ ...p, ...patch }), { code: "bad_request" });
  h.opts.readOnly = true;
  await assert.rejects(h.commit(p), { code: "forbidden" });
  h.opts.readOnly = false;
  h.archive({ repos: [{ path, name: "changed" }] });
  await assert.rejects(h.commit(p), { code: "conflict" });
  const next = h.select(await h.preview());
  renameSync(path, path + "-old");
  h.folder("projects", "source");
  await assert.rejects(h.commit(next), { code: "conflict" });
  const last = h.select(await h.preview());
  h.state.version++;
  await assert.rejects(h.commit(last), { code: "conflict" });
  const revoke = h.select(await h.preview());
  const read = h.host.hc.docGet;
  h.host.hc.docGet = async name => {
    const reply = await read(name);
    h.owner.online = false;
    return reply;
  };
  await assert.rejects(h.commit(revoke), { code: "forbidden" });
  assert.equal(h.state.writes, 0);
});

test("preview never depends on a writable core; an unavailable core cannot report a successful import", async t => {
  const h = fixture(t);
  h.host.sources = [];
  assert.equal(h.hello()?.workspaceImport, false);
  const plan = await h.preview({ roots: [h.root] });
  assert.equal(plan.candidates.length, 1);
  await assert.rejects(h.commit(h.select(plan)), { code: "unsupported" });
  assert.equal(h.state.writes, 0);
});

test("a CAS conflict does not rebase behind the user; a lost commit response is resolved from reserved ids", async t => {
  const h = fixture(t);
  const source = { roots: [h.root] };
  const initial = await h.preview(source);
  h.state.beforeWrite = () => { h.state.version++; };
  await assert.rejects(h.commit(h.select(initial)), { code: "conflict" });
  assert.equal(h.state.writes, 1);
  assert.equal(h.state.doc.spaces.length, 0);
  h.state.beforeWrite = () => {};
  h.state.afterWrite = () => { throw new Error("lost response"); };
  const p = h.select(await h.preview(source));
  const done = await h.commit(p);
  assert.equal(done.created.length, 1);
  assert.equal(done.created[0]?.spaceId, h.state.doc.spaces[0]?.id);
  assert.deepEqual(await h.commit(p), done);
  assert.deepEqual((await h.undo(done.importId)).undone, [done.created[0]!.spaceId]);
  assert.equal(h.state.writes, 3);
});

test("undo removes only identical empty metadata; edited, active, attached and unrelated spaces survive", async t => {
  const h = fixture(t);
  const roots = ["unchanged", "edited", "pinned", "attached", "active", "opened"].map(name => h.folder("projects", name));
  const done = await h.commit(h.select(await h.preview({ roots })));
  const space = (name: string) => h.state.doc.spaces.find(s => s.name === name)!;
  const unchanged = space("unchanged").id;
  space("edited").name = "renamed";
  space("pinned").color = "ansi1";
  h.host.hc.terminals.set("attached", { address: "attached", labels: { "herdr.space": space("attached").id } });
  h.state.doc.activeSpaceId = space("active").id;
  space("opened").tabs.push({ id: "t", name: "opened", root: { type: "block", id: "node" } });
  h.state.doc.spaces.push({ id: randomUUID(), name: "unrelated", folder: h.base, tabs: [] });
  h.state.version++;
  const keep = h.state.doc.spaces.filter(sp => sp.id !== unchanged);
  await assert.rejects(h.rpc(h.second.id, "workspace.undoImport", { importId: done.importId }), { code: "not_found" });
  const [a, b] = await Promise.all([h.undo(done.importId), h.undo(done.importId)]);
  assert.deepEqual(a, b);
  assert.deepEqual(a.undone, [unchanged]);
  assert.equal(a.skipped.length, roots.length - 1);
  assert.deepEqual(h.state.doc.spaces, keep);
  assert.deepEqual(await h.undo(done.importId), a);
  assert.equal(h.state.writes, 2);
});

test("seeded duplicate-name and folder variants never alias spaces; missing folders are reported, not created", async t => {
  const h = fixture(t);
  const groups = ["red", "green", "blue"];
  const pick = seeded(groups.length);
  const rows = Array.from({ length: groups.length ** 3 }, (_, i) => ({
    folder: h.folder("projects", String(i)), name: groups[pick(groups.length)],
  }));
  const absent = join(h.root, "missing");
  h.archive({ folderWorkspaces: [...rows, { folder: absent }] });
  const plan = await h.preview();
  assert.equal(plan.candidates.find(c => c.folder === absent)?.conflict, "unreadable");
  const result = await h.commit(h.select(plan));
  assert.equal(result.created.length, new Set(rows.map(r => r.name)).size);
  assert.equal(result.created.length + result.skipped.length, rows.length + 1);
  assert.equal(new Set(result.created.map(c => c.folder)).size, result.created.length);
  assert.equal(result.skipped.filter(s => s.reason === "unreadable").length, 1);
  assert.throws(() => statSync(absent), { code: "ENOENT" });
});

test("a directory swapped during doc.get is refused at the last filesystem boundary, before CAS", async t => {
  const h = fixture(t);
  const source = h.folder("projects", "original");
  h.archive({ repos: [{ path: source }] });
  const selected = h.select(await h.preview());
  const snapshot = h.host.hc.docGet;
  h.host.hc.docGet = async name => {
    const reply = await snapshot(name);
    renameSync(source, source + "-old");
    symlinkSync(h.folder("outside"), source, "junction");
    return reply;
  };
  await assert.rejects(h.commit(selected), { code: "conflict" });
  assert.equal(h.state.writes, 0);
});

test("an empty wire reply cannot forge a successful doc.set; ambiguous replays only re-read", async t => {
  const h = fixture(t);
  const selected = h.select(await h.preview({ roots: [h.root] }));
  const writes: unknown[] = [];
  h.host.hc.docSetCas = async (_name, doc, version) => {
    writes.push(doc);
    return { ok: true, version: version + 1 };
  };
  await assert.rejects(h.commit(selected), { code: "conflict" });
  assert.equal(h.state.doc.spaces.length, 0);
  assert.equal(writes.length, 1);
  h.state.doc = structuredClone(writes[0] as HerdrDoc);
  h.state.version++;
  const observed = await h.commit(selected);
  assert.equal(observed.created[0]?.spaceId, h.state.doc.spaces[0]?.id);
  assert.equal(writes.length, 1);
});

test("undo refuses unverified terminal inventories, and can retry a failed preflight without losing its receipt", async t => {
  const h = fixture(t);
  const batch = await h.commit(h.select(await h.preview({ roots: [h.root] })));
  const list = h.host.hc.listAll;
  h.host.hc.listAll = async verified => {
    assert.equal(verified, true);
    throw new Error("terminal.list unavailable");
  };
  await assert.rejects(h.undo(batch.importId), { code: "conflict" });
  assert.equal(h.state.writes, 1);
  h.host.hc.listAll = list;
  const retry = await h.undo(batch.importId);
  assert.deepEqual(retry.undone, [batch.created[0]!.spaceId]);
  assert.equal(h.state.writes, 2);
});

test("viewer revocation during the CAS cannot return the imported folder; a different viewer cannot replay it", async t => {
  const h = fixture(t);
  const request = h.select(await h.preview({ roots: [h.root] }));
  h.state.afterWrite = () => { h.owner.online = false; };
  await assert.rejects(h.commit(request), { code: "forbidden" });
  assert.equal(h.state.writes, 1);
  await assert.rejects(h.rpc(h.second.id, "workspace.importSpaces", request), { code: "not_found" });
  h.owner.online = true;
  assert.equal((await h.commit(request)).created.length, 1);
  assert.equal(h.state.writes, 1);
});

test("late desktop inventory completions cannot repopulate the cache after import and undo", async t => {
  const h = fixture(t);
  const first = deferred<Awaited<ReturnType<typeof h.host.app.ls>>>();
  const second = deferred<Awaited<ReturnType<typeof h.host.app.ls>>>();
  const inventory = () => ({ spaces: h.state.doc.spaces.map(sp => ({ id: sp.id, name: sp.name, tabs: [] })) });
  let reads = 0;
  h.host.app["readWindow"] = async () => {
    reads++;
    if (reads === 1) return first.promise;
    if (reads === 2) return second.promise;
    return inventory();
  };
  const old = h.host.app.ls();
  const before = inventory();
  const done = await h.commit(h.select(await h.preview({ roots: [h.root] })));
  const current = h.host.app.ls();
  assert.equal(reads, 2);
  first.resolve(before);
  await old;
  const alsoCurrent = h.host.app.ls();
  second.resolve(inventory());
  assert.equal((await current).spaces.length, 1);
  assert.equal((await alsoCurrent).spaces.length, 1);
  assert.equal(reads, 2);
  await h.undo(done.importId);
  assert.equal((await h.host.app.ls()).spaces.length, 0);
  assert.equal(reads, 3);
});

test("archive references preserve exact path identity rather than silently trimming to a real folder", async t => {
  const h = fixture(t);
  const path = h.folder("projects", "legitimate");
  for (const value of [path + "\n", path + " ", " " + path, path + "\ud800"]) {
    for (const field of ["folder", "path", "worktreePath", "rootPath"]) {
      h.archive({ repos: [{ [field]: value }] });
      await assert.rejects(h.preview(), { code: "bad_request" });
    }
  }
  assert.equal(h.state.writes, 0);
});

test("expired reviews and undo receipts are not reusable at their exact deadline", async t => {
  const h = fixture(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const request = () => h.preview({ roots: [h.root] }).then(h.select);
  const first = await request();
  t.mock.timers.tick(IMPORT_REVIEW_MS);
  await assert.rejects(h.commit(first), { code: "not_found" });
  assert.equal(h.state.writes, 0);
  const done = await h.commit(await request());
  t.mock.timers.tick(IMPORT_UNDO_MS);
  await assert.rejects(h.undo(done.importId), { code: "not_found" });
  assert.equal(h.state.doc.spaces.length, 1);
  assert.equal(h.state.writes, 1);
});

test("raw terminal list failures never authorize removal, unlike an explicit empty inventory", async t => {
  const h = fixture(t);
  const hc = h.host.hc;
  hc.listAll = HcAdapter.prototype.listAll;
  const batch = await h.commit(h.select(await h.preview({ roots: [h.root] })));
  for (const reply of [null, {}, { result: {} }, { result: { terminals: "unknown" } },
    { error: "failed", result: { terminals: [] } }, { result: { terminals: [{}] } }]) {
    hc["oneShot"] = async () => reply;
    await assert.rejects(h.undo(batch.importId), { code: "conflict" });
    assert.equal(h.state.writes, 1);
  }
  hc["oneShot"] = async () => ({ result: { terminals: [] } });
  const undone = await h.undo(batch.importId);
  assert.deepEqual(undone.undone, batch.created.map(space => space.spaceId));
});
