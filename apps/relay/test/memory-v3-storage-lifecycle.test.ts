import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { ASSISTANT_MEMORY_LIMITS, type AssistantMemoryKind } from "@herdr-pocket/protocol";
import { ConfigError, Sealer } from "../src/assistant/configstore.ts";
import { MemoryMeshStore } from "../src/assistant/memoryStore.ts";
import { StructuredMemoryStore } from "../src/assistant/structuredMemory.ts";
import { MemoryMeshEngine } from "../src/assistant/memoryMeshEngine.ts";
import { isActiveMemory, projectMemoryScope } from "../src/assistant/memoryMetadata.ts";

const at = Date.UTC(2026, 0, 1);
function fixture(t: TestContext) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE settings(key TEXT PRIMARY KEY, json TEXT NOT NULL)");
  const sealer = new Sealer(null);
  const open = () => new MemoryMeshStore(db, sealer, { now: () => at });
  return { db, sealer, open, mesh: open(), structured: new StructuredMemoryStore(db, sealer, { now: () => at }) };
}

test("V3 storage: sealed metadata round trips and legacy scope follows evidence, not current workspace", t => {
  const { mesh, db, sealer, open } = fixture(t);
  const spaceName = "  Spring   Exhibition ";
  const sources = [{ kind: "agent_turn" as const, spaceName, at }];
  const kinds: AssistantMemoryKind[] = ["profile", "preference", "rule", "reference", "fact", "procedure", "episode"];
  const records = kinds.map(memoryKind => mesh.create({
    fact: "记忆语义 " + memoryKind, memoryKind, sources, why: "来自工作区明确约定", sourceQuote: "原文已确认",
  }).node);
  const reload = open();
  for (const n of records) {
    const saved = reload.get(n.id)!;
    assert.equal(saved.memoryKind, n.memoryKind);
    assert.equal(saved.memoryStatus, "active");
    assert.equal(saved.why, n.why);
    assert.equal(saved.sourceQuote, n.sourceQuote);
    assert.equal(saved.scope, ["profile", "preference", "rule"].includes(n.memoryKind!) ? "global" : "project:spring-exhibition");
  }
  const old = records.find(n => n.memoryKind === "episode")!;
  const payload = JSON.parse(sealer.open(JSON.parse(String(db.prepare("SELECT payload FROM assistant_memories WHERE id=?").get(old.id)!.payload)))!);
  for (const key of ["scope", "memoryKind", "memoryStatus"]) delete payload[key];
  db.prepare("UPDATE assistant_memories SET payload=? WHERE id=?").run(JSON.stringify(sealer.seal(JSON.stringify(payload))), old.id);
  assert.equal(open().get(old.id)?.scope, projectMemoryScope(spaceName));
  const changed = reload.update(old.id, { memoryKind: "rule", why: "新的约定" }).node;
  assert.equal(changed.temporalKind, "commitment");
  assert.equal(changed.scope, old.scope);
  assert.equal(changed.why, "新的约定");
  assert.throws(() => reload.create({ fact: old.fact, scope: "project:" }), ConfigError);
});

test("V3 storage: scope/lifecycle before top-K; candidate and superseded nodes cannot consume slots or co-recall", t => {
  const { mesh, open } = fixture(t);
  const subject = { fact: "展览预约入口", topicKey: "booking", authority: "assistant" as const };
  const scope = projectMemoryScope("gallery");
  const local = mesh.create({ ...subject, scope }).node;
  const draft = mesh.create({ ...subject, scope, memoryStatus: "candidate", fact: "展览预约入口尚未确认" }).node;
  assert.notEqual(local.id, draft.id);
  assert.equal(mesh.get(local.id)?.fact, subject.fact);
  const other = Array.from({ length: ASSISTANT_MEMORY_LIMITS.maxSearchLimit + 1 }, (_, i) =>
    mesh.create({ ...subject, scope: "agent:private-" + i, pinned: true }, { skipAutoLinks: true }).node);
  const scopes = [scope];
  const result = mesh.search(subject.fact, { scopes, limit: 1, recordRecall: true });
  assert.deepEqual(result.hits.map(h => h.node.id), [local.id]);
  assert.deepEqual(result.edges, []);
  assert.equal(mesh.list({ scopes }).nodes.length, 2);
  assert.equal(mesh.stats().activeNodes, other.length + 1);
  assert.equal(mesh.get(draft.id)?.recallCount, 0);
  mesh.consolidate();
  assert.ok(other.every(n => isActiveMemory(mesh.get(n.id)!)));
  mesh.update(draft.id, { memoryStatus: "active" });
  mesh.createEdge({ sourceId: draft.id, targetId: local.id, relation: "supersedes" });
  const reload = open();
  assert.equal(reload.get(local.id)?.supersededBy, draft.id);
  assert.equal(reload.get(local.id)?.memoryStatus, "superseded");
  assert.equal(reload.get(local.id)?.validity, "historical");
  assert.deepEqual(reload.list({ scopes, activeOnly: true }).nodes.map(n => n.id), [draft.id]);
  assert.deepEqual(reload.search(subject.fact, { scopes, includeDisputed: true }).hits.map(h => h.node.id), [draft.id]);
  assert.equal(reload.recordUsefulHits([local.id]), 0);
});

test("V3 storage: forgetting erases payload/links; sealed signatures suppress replay across stores and survive rollback", t => {
  const { mesh, open, db, sealer, structured } = fixture(t);
  const fact = "每次导出展览预约名单都要先人工复核";
  const why = "交接时明确提出";
  const node = mesh.create({ fact, why, pinned: true, sourceQuote: fact, tags: [why] }).node;
  const other = mesh.create({ fact: "展览图集按日期排序", linkTo: [{ targetId: node.id }] }).node;
  structured.upsertOwnerRule({ content: fact });
  assert.match(structured.buildStablePromptBlock(), new RegExp(fact));
  assert.equal(mesh.forgetByQuery(node.id, { scopes: ["agent:another"] }).removed, 0);
  assert.equal(mesh.forgetByQuery(node.id).removed, 1);
  assert.equal(mesh.get(node.id), null);
  assert.deepEqual(mesh.edgesForNode(other.id), []);
  const row = db.prepare("SELECT payload FROM assistant_memory_dismissals").get()!;
  const plain = sealer.open(JSON.parse(String(row.payload)))!;
  assert.equal(JSON.parse(plain).memoryStatus, "forgotten");
  for (const word of [fact, why, "复核"]) assert.equal(plain.includes(word), false);
  const reload = open();
  const paraphrase = "用户说：" + fact + "。";
  assert.ok(reload.isForgotten(paraphrase));
  const suppressed = (e: unknown) => e instanceof ConfigError && e.status === 409;
  assert.throws(() => reload.create({ fact: paraphrase, authority: "inferred", scope: "project:booking" }), suppressed);
  assert.throws(() => reload.update(other.id, { fact }), suppressed);
  assert.throws(() => structured.appendDailyNote({ content: fact }), suppressed);
  assert.equal(structured.buildStablePromptBlock(), "");
  db.exec("CREATE TRIGGER veto BEFORE INSERT ON assistant_memories BEGIN SELECT RAISE(ABORT, 'veto'); END");
  assert.throws(() => reload.create({ fact }, { explicitRemember: true }), /veto/);
  assert.ok(open().isForgotten(fact));
  db.exec("DROP TRIGGER veto");
  assert.equal(reload.create({ fact }, { explicitRemember: true }).node.fact, fact);
  assert.equal(open().isForgotten(fact), false);
  assert.match(structured.buildStablePromptBlock(), new RegExp(fact));
});

test("V3 storage: structured exclusion runs before budget; only exposed hard rules count as silent use", t => {
  const { mesh, structured } = fixture(t);
  const rule = mesh.create({ fact: "不得自行发布", memoryKind: "rule", pinned: true }).node;
  const fact = mesh.create({ fact: "预约系统部署于主机", memoryKind: "fact" }).node;
  const exposedIds = [rule.id, fact.id];
  mesh.recordCoreExposure(exposedIds);
  assert.equal(mesh.recordUsefulHits([], at, { exposedIds }), 1);
  assert.equal(mesh.get(rule.id)?.silentExposureCount, 1);
  assert.equal(mesh.get(rule.id)?.usefulCount, 0, "silence is not a verified reply hit");
  assert.equal(mesh.get(rule.id)?.confidence, rule.confidence);
  assert.equal(mesh.get(fact.id)?.usefulCount, 0);
  structured.upsertOwnerRule({ key: "owner-rule", content: rule.fact, priority: 90 });
  structured.upsertOwnerRule({ content: "写入完成后复核", priority: 60 });
  const selected = structured.buildStablePromptBlock({ maxRules: 1, excludeFact: (text, key) => key === "owner-rule" && text === rule.fact });
  assert.match(selected, /写入完成后复核/);
  assert.doesNotMatch(selected, /不得自行发布/);
});

test("V3 storage: domain aliases give direct bilingual hits on the shipped ABI and fallback, without editing facts", () => {
  const pairs = [
    ["研发", "engineering"], ["原型", "product"], ["界面", "ui"], ["上线", "deployment"],
    ["主机", "server"], ["发版", "release"], ["手机", "mobile"], ["飞书", "community"],
    ["记住", "memory"], ["流水线", "workflow"], ["回归", "testing"],
  ] as const;
  const nodes = pairs.map(([fact]) => ({
    fact, id: fact, tags: [], temporalKind: "understanding" as const, validity: "current" as const,
    confidence: 1, authority: "owner" as const, updatedAt: at, pinned: false,
  }));
  for (const forceFallback of [true, false]) {
    const engine = new MemoryMeshEngine({ forceFallback });
    engine.sync(nodes, []);
    for (const [fact, query] of pairs) {
      const [hit] = engine.search(query, { nowMs: at });
      assert.equal(hit?.id, fact, query);
      assert.equal(hit?.hop, 0);
    }
  }
  assert.deepEqual(nodes.map(n => n.fact), pairs.map(([fact]) => fact));
});
