import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { Agent, SubSession } from "@herdr-pocket/protocol";
import {
  AntigravityWorkerIdentity,
  classifyAntigravityChild,
  countAntigravitySwarmWorkersSync,
  resolveHostSubagentSendTarget,
  unwrapAntigravityArgString,
} from "../src/antigravityWorkerIdentity.ts";
import { Host } from "../src/host.ts";
import { UnifloAdapter } from "../src/uniflo.ts";

async function writeTranscript(geminiRoot: string, convId: string, lines: unknown[]): Promise<string> {
  const dir = join(geminiRoot, "antigravity-cli", "brain", convId, ".system_generated", "logs");
  await mkdir(dir, { recursive: true });
  const filePath = join(dir, "transcript.jsonl");
  await writeFile(filePath, lines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf8");
  return filePath;
}

async function writeMembersJson(
  geminiRoot: string,
  parentId: string,
  members: Record<string, { conversation_id: string; role: "coordinator" | "worker" }>,
): Promise<string> {
  const dir = join(geminiRoot, "antigravity-cli", "brain", parentId, ".system_generated", "swarm");
  await mkdir(dir, { recursive: true });
  const filePath = join(dir, "members.json");
  await writeFile(filePath, JSON.stringify({ title: "Test Swarm", members }, null, 2), "utf8");
  return filePath;
}

function makeSubRow(parentId: string, childId: string, title: string, status: SubSession["status"] = "idle"): SubSession {
  return {
    key: `antigravity:${childId}`,
    parent: `antigravity:${parentId}`,
    harness: "antigravity",
    title,
    status,
    updatedAt: 1_700_000_000_000,
    children: 0,
  };
}

describe("hostd AntigravityWorkerIdentity & subagent.send: Swarm Worker vs Subagent separation", () => {
  test("unwrapAntigravityArgString decodes JSON-stringified Antigravity tool args without altering plain strings", () => {
    assert.equal(unwrapAntigravityArgString('"Independent Read-Only QA"'), "Independent Read-Only QA");
    assert.equal(unwrapAntigravityArgString('"qa"'), "qa");
    assert.equal(unwrapAntigravityArgString('"self"'), "self");
    assert.equal(unwrapAntigravityArgString('"line1\\nline2"'), "line1\nline2");
    assert.equal(unwrapAntigravityArgString("plain value"), "plain value");
    assert.equal(unwrapAntigravityArgString(undefined), undefined);
  });

  test("mixed Antigravity parent classifies members.json swarm workers vs invoke_subagent subagents (including self/research/coder/qa/custom)", async (t) => {
    const geminiRoot = await mkdtemp(join(tmpdir(), "pocket-agy-mixed-"));
    t.after(() => rm(geminiRoot, { recursive: true, force: true }));

    const parentId = "parent-mixed-1";
    const swMonitorId = "sw-monitor-1";
    const swQaWorkerId = "sw-qa-1";
    const subSelfId = "sub-self-1";
    const subResearchId = "sub-research-1";
    const subCoderId = "sub-coder-1";
    const subQaId = "sub-qa-1";
    const subCustomId = "sub-custom-1";

    // Authoritative swarm roster: ONLY swMonitorId and swQaWorkerId are Swarm workers
    await writeMembersJson(geminiRoot, parentId, {
      coordinator: { conversation_id: parentId, role: "coordinator" },
      monitor: { conversation_id: swMonitorId, role: "worker" },
      qa: { conversation_id: swQaWorkerId, role: "worker" },
    });

    const parentTranscript = await writeTranscript(geminiRoot, parentId, [
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [
          { name: "swarm", args: { action: '"add"', name: '"monitor"', brief: '"@monitor Watch stall state"' } },
          { name: "swarm", args: { action: '"add"', name: '"qa"', brief: '"@qa Run swarm QA"' } },
          { name: "invoke_subagent", args: { TypeName: '"self"', Prompt: '"Check build log"' } },
          { name: "invoke_subagent", args: { TypeName: '"research"', Role: '"API Scout"', Prompt: '"Survey endpoints"' } },
          { name: "invoke_subagent", args: { TypeName: '"coder"', Role: '"Auth Fixer"', Prompt: '"Fix token refresh"' } },
          { name: "invoke_subagent", args: { TypeName: '"qa"', Role: '"Independent QA"', Prompt: '"Verify regression"' } },
          { name: "invoke_subagent", args: { TypeName: '"gift-creator"', Role: '"Gift Designer"', Prompt: '"Design gift assets"' } },
        ],
      },
      { step_index: 2, type: "GENERIC", status: "DONE", source: "MODEL", content: `Created At: 2026-01-01\n{"status":"added","name":"monitor","conversation_id":"${swMonitorId}"}` },
      { step_index: 3, type: "GENERIC", status: "DONE", source: "MODEL", content: `Created At: 2026-01-01\n{"status":"added","name":"qa","conversation_id":"${swQaWorkerId}"}` },
      { step_index: 4, type: "GENERIC", status: "DONE", source: "MODEL", content: `Created At: 2026-01-01\nCreated the following subagent:\n{"conversationId":"${subSelfId}"}` },
      { step_index: 5, type: "GENERIC", status: "DONE", source: "MODEL", content: `Created At: 2026-01-01\nCreated the following subagent:\n{"conversationId":"${subResearchId}"}` },
      { step_index: 6, type: "GENERIC", status: "DONE", source: "MODEL", content: `Created At: 2026-01-01\nCreated the following subagent:\n{"conversationId":"${subCoderId}"}` },
      { step_index: 7, type: "GENERIC", status: "DONE", source: "MODEL", content: `Created At: 2026-01-01\nCreated the following subagent:\n{"conversationId":"${subQaId}"}` },
      { step_index: 8, type: "GENERIC", status: "DONE", source: "MODEL", content: `Created At: 2026-01-01\nCreated the following subagent:\n{"conversationId":"${subCustomId}"}` },
    ]);

    const rows: SubSession[] = [
      makeSubRow(parentId, swMonitorId, "monitor", "working"),
      makeSubRow(parentId, swQaWorkerId, "qa", "idle"),
      makeSubRow(parentId, subSelfId, "self", "working"),
      makeSubRow(parentId, subResearchId, "research", "idle"),
      makeSubRow(parentId, subCoderId, "coder", "done"),
      makeSubRow(parentId, subQaId, "qa", "idle"),
      makeSubRow(parentId, subCustomId, "gift-creator", "working"),
    ];

    const id = new AntigravityWorkerIdentity({ geminiRoot });
    const enriched = await id.enrich(
      `antigravity:${parentId}`,
      rows,
      async () => ({ events: [] }),
      async () => parentTranscript,
    );

    const byKey = new Map(enriched.map((r) => [r.key, r]));
    // 1. Both Swarm workers are tagged swarm_worker with exact roster names & unwrapped previews
    assert.equal(byKey.get(`antigravity:${swMonitorId}`)?.kind, "swarm_worker");
    assert.equal(byKey.get(`antigravity:${swMonitorId}`)?.swarmRosterName, "monitor");
    assert.equal(byKey.get(`antigravity:${swMonitorId}`)?.preview, "@monitor Watch stall state");

    assert.equal(byKey.get(`antigravity:${swQaWorkerId}`)?.kind, "swarm_worker");
    assert.equal(byKey.get(`antigravity:${swQaWorkerId}`)?.swarmRosterName, "qa");

    // 2. All 5 invoke_subagent children (including self, research, coder, qa, gift-creator) are tagged subagent!
    const selfOut = byKey.get(`antigravity:${subSelfId}`);
    assert.equal(selfOut?.kind, "subagent");
    assert.equal(selfOut?.swarmRosterName, undefined);
    assert.equal(selfOut?.title, undefined, "generic bare self title strips cleanly per AntigravityWorkerIdentity contract");
    assert.equal(selfOut?.preview, "Check build log");

    const resOut = byKey.get(`antigravity:${subResearchId}`);
    assert.equal(resOut?.kind, "subagent");
    assert.equal(resOut?.role, "API Scout", "JSON-quoted Role must be cleanly unwrapped");
    assert.equal(resOut?.preview, "Survey endpoints");

    const qaSubOut = byKey.get(`antigravity:${subQaId}`);
    assert.equal(qaSubOut?.kind, "subagent");
    assert.equal(qaSubOut?.role, "Independent QA");
    assert.equal(qaSubOut?.swarmRosterName, undefined);

    const customOut = byKey.get(`antigravity:${subCustomId}`);
    assert.equal(customOut?.kind, "subagent");
    assert.equal(customOut?.role, "Gift Designer");
    assert.equal(customOut?.swarmRosterName, undefined);

    // 3. Synchronous swarm worker counter accurately counts ONLY the 2 swarm workers (1 working) out of 7 total children!
    const childByParent = new Map<string, Map<string, "idle" | "work">>([
      [
        `antigravity:${parentId}`,
        new Map([
          [`antigravity:${swMonitorId}`, "work"],
          [`antigravity:${swQaWorkerId}`, "idle"],
          [`antigravity:${subSelfId}`, "work"],
          [`antigravity:${subResearchId}`, "idle"],
          [`antigravity:${subCoderId}`, "idle"],
          [`antigravity:${subQaId}`, "idle"],
          [`antigravity:${subCustomId}`, "work"],
        ]),
      ],
    ]);
    assert.deepEqual(
      countAntigravitySwarmWorkersSync(`antigravity:${parentId}`, parentTranscript, childByParent, geminiRoot),
      [2, 1],
    );
  });

  test("pure subagent parent with NO members.json and empty parent transcript still classifies custom slug subagents as 'subagent' via local probe", async (t) => {
    const geminiRoot = await mkdtemp(join(tmpdir(), "pocket-agy-puresub-"));
    t.after(() => rm(geminiRoot, { recursive: true, force: true }));

    const parentId = "parent-subonly-1";
    const childCustomId = "child-custom-arch-1";
    const parentTranscript = await writeTranscript(geminiRoot, parentId, [
      { step_index: 0, type: "USER_INPUT", content: "Run research and custom subagent" },
    ]);
    await writeTranscript(geminiRoot, childCustomId, [
      { step_index: 0, type: "SYSTEM_MESSAGE", content: "<SYSTEM_MESSAGE>\n[Message] sender=parent content=Audit graph\n</SYSTEM_MESSAGE>" },
    ]);

    const id = new AntigravityWorkerIdentity({ geminiRoot });
    const enriched = await id.enrich(
      `antigravity:${parentId}`,
      [makeSubRow(parentId, childCustomId, "content-graph-architect", "idle")],
      async () => ({ events: [] }),
      async () => parentTranscript,
    );
    assert.equal(enriched[0]?.kind, "subagent");
    assert.equal(enriched[0]?.swarmRosterName, undefined);

    const directClassify = await classifyAntigravityChild(
      `antigravity:${parentId}`,
      `antigravity:${childCustomId}`,
      parentTranscript,
      geminiRoot,
    );
    assert.deepEqual(directClassify, { kind: "subagent" });

    const childByParent = new Map([[`antigravity:${parentId}`, new Map([[`antigravity:${childCustomId}`, "work" as const]])]]);
    assert.deepEqual(
      countAntigravitySwarmWorkersSync(`antigravity:${parentId}`, parentTranscript, childByParent, geminiRoot),
      [0, 0],
    );
  });

  test("subagent.send routes regular Antigravity subagents to coordinator context (NEVER swarm board) and routes verified swarm workers to @roster", async () => {
    const sentToHc: Array<{ addr: string; text: string }> = [];
    const coordAgent: Agent = {
      key: "dev-1/hc:agy-mixed",
      deviceId: "dev-1",
      source: "hc",
      localId: "agy-mixed",
      harness: "antigravity",
      status: "idle",
      isShell: false,
      sessionKey: "antigravity:root-mixed",
      updatedAt: Date.now(),
    };

    const makeHost = (opts: {
      subMeta: { key: string; harness: string; title?: string } | null;
      classified: { kind: "swarm_worker" | "subagent"; swarmRosterName?: string } | null;
    }) => {
      const h = new Host({
        config: {
          server: "http://127.0.0.1:1",
          token: "test-token",
          deviceId: coordAgent.deviceId,
          name: "test-host",
          autoResume: false,
          direct: false,
        },
        autoStartUniflo: false,
        log: () => {},
      });
      (h as any).deviceId = coordAgent.deviceId;
      (h as any).sources = ["hc", "uniflo"];
      (h as any).agents = [coordAgent];
      (h as any).publish = () => {};
      (h as any).publishNow = () => {};
      (h as any).hc.terminals.set(coordAgent.localId, {
        address: coordAgent.localId,
        cols: 100,
        rows: 30,
        status: { app: "antigravity", state: "idle" },
      });
      (h as any).hc.send = async (addr: string, text: string) => {
        sentToHc.push({ addr, text });
      };
      (h as any).hc.snapshotText = async () => "❯ ";
      (h as any).uniflo.descends = async () => true;
      (h as any).uniflo.getSessionMeta = async () => opts.subMeta;
      (h as any).uniflo.classifySubSession = async () => opts.classified;
      (h as any).uniflo.hasWatchdogPeer = async () => false;
      (h as any).watchWaits = () => {};
      return (method: string, params: unknown) => (h as any).handlers[method](params, "viewer-1");
    };

    // 1. Custom invoke_subagent ("gift-creator") verified locally as subagent -> NEVER sent via swarm board, even if client sends rosterName!
    const subRpc = makeHost({
      subMeta: { key: "antigravity:sub-gift", harness: "antigravity", title: "gift-creator" },
      classified: { kind: "subagent" },
    });
    const r1 = await subRpc("subagent.send", {
      agent: coordAgent.key,
      sub: "antigravity:sub-gift",
      rosterName: "gift-creator",
      text: "换一组暖色渐变",
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.targetLabel, "gift-creator");
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sentToHc.at(-1)?.text, "关于子 Agent「gift-creator」：\n换一组暖色渐变");
    assert.equal(sentToHc.at(-1)?.text.includes("swarm 消息板"), false);

    // 2. Built-in subagent ("research") without local verification -> still NEVER sent via swarm board!
    const resRpc = makeHost({
      subMeta: { key: "antigravity:sub-res", harness: "antigravity", title: "research" },
      classified: null,
    });
    await resRpc("subagent.send", {
      agent: coordAgent.key,
      sub: "antigravity:sub-res",
      text: "补查错误码",
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sentToHc.at(-1)?.text, "关于子 Agent「research」：\n补查错误码");

    // 3. Genuine Swarm worker verified via members.json (even when named "qa") -> routes via swarm board @qa!
    const swRpc = makeHost({
      subMeta: { key: "antigravity:sw-qa", harness: "antigravity", title: "qa" },
      classified: { kind: "swarm_worker", swarmRosterName: "qa" },
    });
    const r3 = await swRpc("subagent.send", {
      agent: coordAgent.key,
      sub: "antigravity:sw-qa",
      text: "补充并发压测",
    });
    assert.equal(r3.targetLabel, "@qa");
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sentToHc.at(-1)?.text, "请立刻通过 swarm 消息板向 @qa 转达我的指令：\n补充并发压测");

    // 4. Direct unit check of resolveHostSubagentSendTarget when client sets subKind='subagent'
    const resolved = resolveHostSubagentSendTarget({
      parentHarness: "antigravity",
      subKey: "antigravity:sub-x",
      subMeta: { harness: "antigravity", title: "custom-auditor" },
      resolvedLocal: null,
      requestedRoster: "custom-auditor",
      requestedSubKind: "subagent",
    });
    assert.equal(resolved.kind, "subagent");
    assert.equal(resolved.effectiveRoster, null);
  });

  test("QA #253 regressions: tilde source + localhost guard, cold-start classifySubSession fallback, sharded swarm add, and bare self cache completion", async (t) => {
    const fakeHome = await mkdtemp(join(tmpdir(), "pocket-agy-qa253-"));
    const savedHome = process.env.HOME;
    const savedProfile = process.env.USERPROFILE;
    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;
    t.after(async () => {
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
      if (savedProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = savedProfile;
      await rm(fakeHome, { recursive: true, force: true });
    });

    const geminiRoot = join(fakeHome, ".gemini");
    const parentId = "parent-qa253";
    const swId = "sw-mon-253";
    const subGiftId = "sub-gift-253";
    const subSelfId = "sub-self-253";
    const parentTranscript = await writeTranscript(geminiRoot, parentId, [
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "invoke_subagent", args: { TypeName: '"self"', Prompt: '"Inspect queue"' } }],
      },
      {
        step_index: 2,
        type: "GENERIC",
        status: "DONE",
        source: "MODEL",
        content: `Created At: 2026-01-01\nCreated the following subagent:\n{"conversationId":"${subSelfId}"}`,
      },
    ]);
    await writeMembersJson(geminiRoot, parentId, {
      coordinator: { conversation_id: parentId, role: "coordinator" },
      monitor: { conversation_id: swId, role: "worker" },
    });
    const tildePath = `~/.gemini/antigravity-cli/brain/${parentId}/.system_generated/logs/transcript.jsonl`;

    // 1. Tilde-prefixed `s.source` expands on localhost Uniflo and computes exact swarmWorkers, while remote Uniflo skips local ~/.gemini!
    const localUniflo = new UnifloAdapter("http://127.0.0.1:1");
    const remoteUniflo = new UnifloAdapter("https://pocket.example.com:7311");
    t.after(() => {
      localUniflo.stop();
      remoteUniflo.stop();
    });
    const parentSession = {
      key: `antigravity:${parentId}`,
      harness: "antigravity",
      title: "Root",
      cwd: "/workspace/demo",
      source: tildePath,
      updated_at: 1_700_000_000_000,
      status: "work" as const,
    };
    for (const adapter of [localUniflo, remoteUniflo]) {
      (adapter as any).sessions = [parentSession];
      (adapter as any).childByParent.set(`antigravity:${parentId}`, new Map([
        [`antigravity:${swId}`, "work"],
        [`antigravity:${subGiftId}`, "work"],
      ]));
      (adapter as any).childCounts.set(`antigravity:${parentId}`, [2, 2]);
    }
    const baseAgent: Agent = {
      key: "dev-1/hc:a1",
      deviceId: "dev-1",
      source: "hc",
      localId: "a1",
      harness: "antigravity",
      cwd: "/workspace/demo",
      sessionKey: `antigravity:${parentId}`,
      status: "working",
      isShell: false,
      updatedAt: 1_700_000_000_000,
    };
    const hints = new Map([[baseAgent.key, `antigravity:${parentId}`]]);
    const [enrichedLocal] = localUniflo.enrich([baseAgent], new Map(), hints);
    assert.equal(enrichedLocal?.subagents, 2);
    assert.equal(enrichedLocal?.swarmWorkers, 1, "localhost Uniflo must expand ~/.gemini and count 1 swarm worker");
    assert.equal(enrichedLocal?.swarmWorkersWorking, 1);

    const [enrichedRemote] = remoteUniflo.enrich([baseAgent], new Map(), hints);
    assert.equal(enrichedRemote?.subagents, 2);
    assert.equal(enrichedRemote?.swarmWorkers, undefined, "remote Uniflo must NEVER read local ~/.gemini");

    // 2. Cold-start classifySubSession falls back to sessionSourcePath (even when sessions[] and sourcePathCache are empty)
    const coldUniflo = new UnifloAdapter("http://127.0.0.1:1");
    t.after(() => coldUniflo.stop());
    let coldGetCalls = 0;
    (coldUniflo as any).get = async (url: string) => {
      coldGetCalls += 1;
      if (url === `/v1/sessions/${encodeURIComponent(`antigravity:${parentId}`)}`) {
        return { key: `antigravity:${parentId}`, source: tildePath };
      }
      throw new Error("not found");
    };
    assert.deepEqual(
      await coldUniflo.classifySubSession(`antigravity:${parentId}`, `antigravity:${subGiftId}`),
      { kind: "subagent" },
    );
    assert.deepEqual(
      await coldUniflo.classifySubSession(`antigravity:${parentId}`, `antigravity:${swId}`),
      { kind: "swarm_worker", swarmRosterName: "monitor" },
    );
    assert.equal(coldGetCalls, 1, "sessionSourcePath caches after first cold lookup");

    // Concurrent miss burst coalesces onto 1 flight and caches negative miss
    let missCalls = 0;
    const missUniflo = new UnifloAdapter("http://127.0.0.1:1");
    t.after(() => missUniflo.stop());
    (missUniflo as any).get = async () => {
      missCalls += 1;
      throw new Error("404");
    };
    const burstRes = await Promise.all(
      Array.from({ length: 8 }, () => missUniflo.classifySubSession("antigravity:missing-parent", "antigravity:c1")),
    );
    assert.equal(burstRes.every((r) => r === null), true);
    assert.equal(missCalls, 1, "concurrent cold misses must coalesce into a single flight");

    // 3. Sharded swarm add (`n > 1` / `tasks`) via non-local REST events preserves exact shard names (`worker-1`, `worker-2`)
    const shardId = new AntigravityWorkerIdentity({ geminiRoot });
    const shardParent = "antigravity:remote-parent";
    const shardRows: SubSession[] = [
      { key: "antigravity:sh-1", parent: shardParent, harness: "antigravity", title: "worker-1", status: "working", updatedAt: 1, children: 0 },
      { key: "antigravity:sh-2", parent: shardParent, harness: "antigravity", title: "worker-2", status: "working", updatedAt: 2, children: 0 },
    ];
    const shardEnriched = await shardId.enrich(shardParent, shardRows, async () => ({
      events: [
        {
          session: shardParent,
          kind: "tool_call",
          name: "swarm",
          call_id: "s1:0",
          input: { action: "add", name: "worker", tasks: ["slice-a", "slice-b"], brief: "Process shards" },
        },
        {
          session: shardParent,
          kind: "tool_result",
          name: "swarm",
          call_id: "s1:0",
          output: JSON.stringify({
            status: "added",
            workers: [
              { name: "worker-1", conversation_id: "sh-1" },
              { name: "worker-2", conversation_id: "sh-2" },
            ],
          }),
        },
      ],
    }));
    assert.equal(shardEnriched.find((r) => r.key === "antigravity:sh-1")?.swarmRosterName, "worker-1");
    assert.equal(shardEnriched.find((r) => r.key === "antigravity:sh-2")?.swarmRosterName, "worker-2");
    assert.equal(shardEnriched.find((r) => r.key === "antigravity:sh-1")?.title, "worker-1");
    assert.equal(shardEnriched.find((r) => r.key === "antigravity:sh-2")?.title, "worker-2");

    // 4. Bare `self` invoke_subagent with matched parentCall completes locally (0 HTTP event pages & hits complete cache on repeat!)
    const selfId = new AntigravityWorkerIdentity({ geminiRoot });
    let selfHttpPages = 0;
    const selfRow = makeSubRow(parentId, subSelfId, "self", "working");
    const firstSelf = await selfId.enrich(
      `antigravity:${parentId}`,
      [selfRow],
      async () => {
        selfHttpPages += 1;
        return { events: [] };
      },
      async () => parentTranscript,
    );
    assert.equal(firstSelf[0]?.kind, "subagent");
    assert.equal(firstSelf[0]?.parentCall, "s1:0");
    assert.equal(selfHttpPages, 0, "matched bare self subagent must resolve locally with 0 HTTP event pages");

    let secondSourceCalls = 0;
    const secondSelf = await selfId.enrich(
      `antigravity:${parentId}`,
      [selfRow],
      async () => {
        selfHttpPages += 1;
        return { events: [] };
      },
      async () => {
        secondSourceCalls += 1;
        return parentTranscript;
      },
    );
    assert.equal(secondSelf[0]?.kind, "subagent");
    assert.equal(selfHttpPages, 0);
    assert.equal(secondSourceCalls, 0, "matched bare self subagent must hit complete cache with zero repeat stat/IO");
  });
});
