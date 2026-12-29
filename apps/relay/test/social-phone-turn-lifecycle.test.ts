import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import type { SocialPhoneActivityEvent } from "@herdr-pocket/protocol";
import type { Assistant } from "../src/assistant/assistant.ts";
import { SocialPhoneService } from "../src/assistant/socialPhoneService.ts";

type Inbound = Parameters<SocialPhoneService["handleBridgeInbound"]>[0];
type Ingest = Parameters<Assistant["ingestChannelMessage"]>[0];

function inbound(externalMessageId?: string, connectorId = "team"): Inbound {
  const channel = "wechat";
  const roomId = "discussion";
  return {
    channel, connectorId, roomId, externalMessageId,
    text: "进度如何？", senderRole: "external", isMentioned: true,
    origin: { channel, connectorId, threadId: roomId, externalMessageId, chatType: "group", direction: "inbound" },
  };
}

function setup(t: TestContext, respond: (input: Ingest) => string | Promise<string>) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const events: SocialPhoneActivityEvent[] = [];
  const requests: Ingest[] = [];
  const assistant = {
    async ingestChannelMessage(input: Ingest) {
      requests.push(input);
      return { reply: await respond(input) };
    },
    settings: () => ({}),
    projectBots: { store: { listBots: () => [] } },
  } as unknown as Assistant;
  let tick = 0;
  const service = new SocialPhoneService({
    db, now: () => ++tick,
    getAssistant: () => assistant,
    getMainAssistantName: () => "主助理",
    getEnrichedConnectors: () => [],
    getBridges: () => assert.fail("Inbound processing returns the reply to the calling bridge"),
    toViewers(frame) {
      assert.equal(frame.type, "social_phone_event");
      events.push(frame.event);
    },
  });
  return { service, events, requests };
}

function checkChain(events: SocialPhoneActivityEvent[], phases: SocialPhoneActivityEvent["phase"][], settled = false) {
  assert.deepEqual(events.map(event => event.phase), phases);
  const first = events[0]!;
  assert.ok(first.opId && first.turnId && first.threadId);
  for (const [index, event] of events.entries()) {
    assert.equal(event.opId, first.opId);
    assert.equal(event.turnId, first.turnId);
    assert.equal(event.threadId, first.threadId);
    assert.equal(event.seq, index + 1);
    assert.equal(Boolean(event.settled), settled && index === events.length - 1);
    assert.ok(!event.isReplay, "Live frames must not be marked as replayed");
  }
  return first;
}

test("auto-reply stays in one operation; snapshots replay its history without mutating live frames", async t => {
  const { service, events, requests } = setup(t, () => " 正在验收 ");
  const input = inbound("question");
  assert.equal(await service.handleBridgeInbound(input), "正在验收");
  assert.deepEqual(requests, [{
    origin: input.origin, text: input.text, senderRole: input.senderRole, isMentioned: input.isMentioned,
  }]);
  const state = service.getState();
  const { threadId, turnId } = checkChain(events, ["reading", "drafting", "sending", "sent"]);
  assert.deepEqual(JSON.parse(turnId!), [threadId, input.externalMessageId]);
  assert.deepEqual(state.recentActivity, events.map(event => ({ ...event, isReplay: true })));
  const thread = service.store.getThread(threadId);
  assert.ok(thread);
  assert.deepEqual(thread.messages.map(m => m.senderKind), ["external", "assistant"]);
  assert.equal(thread.messages[1]?.replyToMessageId, input.externalMessageId);
  assert.equal(thread.messages[1]?.text, "正在验收");
});

test("blank reply settles reading without a send; missing remote ID falls back to this operation only", async t => {
  const { service, events } = setup(t, () => "  ");
  const input = inbound();
  const run = async () => {
    const start = events.length;
    assert.equal(await service.handleBridgeInbound(input), "");
    const chain = checkChain(events.slice(start), ["reading", "drafting", "reading"], true);
    assert.equal(chain.turnId, chain.opId);
    return chain;
  };
  const first = await run();
  const second = await run();
  assert.notEqual(first.turnId, second.turnId);
  assert.equal(first.threadId, second.threadId);
  assert.deepEqual(service.store.getThread(first.threadId)?.messages.map(m => m.senderKind), ["external", "external"]);
});

test("owner takeover still records the inbound but settles without asking the assistant", async t => {
  const { service, events, requests } = setup(t, () => assert.fail("Owner took over"));
  const input = inbound("owner-handled");
  const thread = service.store.ensureThread({ ...input, chatType: "group" });
  service.setTakeover(thread.id, true);
  assert.equal(await service.handleBridgeInbound(input), "");
  assert.equal(requests.length, 0);
  assert.equal(checkChain(events, ["reading", "reading"], true).threadId, thread.id);
  assert.equal(service.store.getThread(thread.id)?.messages[0]?.externalMessageId, input.externalMessageId);
});

test("ingest rejection closes the same operation with failed and propagates the original error", async t => {
  const error = new Error("ingest rejected");
  const { service, events } = setup(t, () => { throw error; });
  await assert.rejects(service.handleBridgeInbound(inbound("rejected")), err => err === error);
  const { threadId } = checkChain(events, ["reading", "drafting", "failed"]);
  assert.deepEqual(service.store.getThread(threadId)?.messages.map(m => m.senderKind), ["external"]);
});

test("in-flight and completed redelivery must not wake viewers, ingest, or reply again", async t => {
  const reply = "收到";
  const { service, events, requests } = setup(t, () => reply);
  const input = inbound("retry");
  const first = service.handleBridgeInbound(input);
  const inFlight = service.handleBridgeInbound(input);
  assert.deepEqual(await Promise.all([first, inFlight]), [reply, ""]);
  assert.equal(await service.handleBridgeInbound(input), "");
  assert.equal(requests.length, 1);
  const { threadId } = checkChain(events, ["reading", "drafting", "sending", "sent"]);
  const thread = service.store.getThread(threadId);
  assert.deepEqual(thread?.messages.map(m => m.senderKind), ["external", "assistant"]);
  assert.equal(thread?.unreadCount, 1);
});

test("a different account with the same remote message ID still starts an isolated turn", async t => {
  const { service, events, requests } = setup(t, () => "");
  const receive = async (input: Inbound) => {
    const start = events.length;
    await service.handleBridgeInbound(input);
    return checkChain(events.slice(start), ["reading", "drafting", "reading"], true);
  };
  const first = await receive(inbound("shared"));
  const other = await receive(inbound("shared", "support"));
  assert.equal(requests.length, 2);
  assert.notEqual(other.threadId, first.threadId);
  assert.notEqual(other.turnId, first.turnId);
  assert.notEqual(other.opId, first.opId);
  assert.equal(service.store.getThread(other.threadId)?.messages.length, 1);
});

test("overlapping messages in one room keep independent turn IDs and sequences when finished in reverse", async t => {
  let release!: (reply: string) => void;
  const pending = new Promise<string>(resolve => { release = resolve; });
  const { service, events } = setup(t, input => input.origin.externalMessageId === "first" ? pending : "");
  const first = service.handleBridgeInbound(inbound("first"));
  await service.handleBridgeInbound(inbound("second"));
  release("收到");
  await first;
  const firstOp = events[0]?.opId;
  const sent = checkChain(events.filter(event => event.opId === firstOp), ["reading", "drafting", "sending", "sent"]);
  const silent = checkChain(events.filter(event => event.opId !== firstOp), ["reading", "drafting", "reading"], true);
  assert.equal(sent.threadId, silent.threadId);
  assert.notEqual(sent.turnId, silent.turnId);
  assert.equal(service.store.getThread(sent.threadId)?.messages.at(-1)?.replyToMessageId, "first");
});
