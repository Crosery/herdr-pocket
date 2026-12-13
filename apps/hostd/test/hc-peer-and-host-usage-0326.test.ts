import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  parseHcPeerEnvelope,
  resolveHcSenderAgentKey,
  resolvePeerAgent,
  peerLabel,
  type Agent,
  type ConvEvent,
} from "@herdr-pocket/protocol";
import { PeerTimeline } from "../src/peerTimeline.ts";

function makeAgent(partial: Partial<Agent> & { key: string; localId: string; deviceId: string }): Agent {
  return {
    source: "hc",
    harness: "codex",
    status: "idle",
    cwd: "/workspace/demo",
    isShell: false,
    updatedAt: 1_700_000_000_000,
    ...partial,
  };
}

describe("v0.3.26-beta.2: <hc from=...> peer envelope parsing, projection & strict isolation", () => {
  it("parses standard double-quoted, single-quoted, extra-attr, and multiline CRLF <hc> envelopes", () => {
    const cases: Array<{ raw: string; from: string; text: string }> = [
      {
        raw: '<hc from="t4jk">请核对发版说明</hc>',
        from: "t4jk",
        text: "请核对发版说明",
      },
      {
        raw: "  <hc from='t4gj'>\r\n第一行\r\n第二行\r\n</hc>  ",
        from: "t4gj",
        text: "第一行\n第二行",
      },
      {
        raw: '<hc space="s1" from="dev-mac/hc:t4gw" mode="relay">Core QA passed</hc>',
        from: "dev-mac/hc:t4gw",
        text: "Core QA passed",
      },
    ];
    for (const c of cases) {
      const parsed = parseHcPeerEnvelope(c.raw);
      assert.ok(parsed, `expected to parse: ${c.raw}`);
      assert.equal(parsed.from, c.from);
      assert.equal(parsed.text, c.text);
    }
  });

  it("never misclassifies ordinary human prose mentioning <hc> or malformed/empty tags", () => {
    const negatives = [
      "请帮我修一下 <hc from=\"t4jk\">显示问题</hc> 的样式",
      '<hc from="t4jk">前面</hc> 后面还有人话',
      '<hc from="t4jk">   </hc>',
      '<hc from="">hello</hc>',
      "<hc>no from attribute</hc>",
      '<hc from="bad space">text</hc>',
      "normal message without tags",
    ];
    for (const raw of negatives) {
      assert.equal(parseHcPeerEnvelope(raw), null, `must reject non-envelope: ${raw}`);
    }
  });

  it("projects <hc from=...> user_message events into left system/peer events via PeerTimeline", () => {
    const timeline = new PeerTimeline();
    const ev: ConvEvent = {
      kind: "user_message",
      id: "ev-hc-1",
      ts: 1_700_000_000_000,
      pos: "10",
      session: "sess-target",
      text: '<hc from="t4jk">请把左下角文案精简掉</hc>',
    };

    const projected = timeline.project(ev, undefined, (_key, localId) => ({
      ref: { agent: `dev-mac/hc:${localId}`, programPid: 4242, sessionKey: "codex:t4jk" },
      alias: "左侧开发",
    }));

    assert.equal(projected.kind, "system");
    if (projected.kind === "system") {
      assert.equal(projected.subtype, "peer");
      assert.equal(projected.text, "请把左下角文案精简掉");
      assert.equal(projected.peer?.sender.agent, "dev-mac/hc:t4jk");
      assert.equal(projected.peer?.sender.programPid, 4242);
      assert.equal(projected.peer?.alias, "左侧开发");
    }

    // Fallback without resolver still converts cleanly with canonical fallback key
    const fallback = timeline.project(ev);
    assert.equal(fallback.kind, "system");
    if (fallback.kind === "system") {
      assert.equal(fallback.subtype, "peer");
      assert.equal(fallback.text, "请把左下角文案精简掉");
      assert.equal(fallback.peer?.sender.agent, "local/hc:t4jk");
      assert.equal(fallback.peer?.alias, "t4jk");
    }
  });

  it("resolvePeerAgent preserves strict livePeer PID/sessionKey verification while resolving bare <hc> refs", () => {
    const sender = makeAgent({
      key: "dev-mac/hc:t4jk",
      localId: "t4jk",
      deviceId: "dev-mac",
      title: "主开发",
      programPid: 8888,
      sessionKey: "codex:sess-8888",
    });
    const agents = { "dev-mac": [sender] };

    // Bare client-folded <hc> ref (no PID/sessionKey) resolves via origin host + localId
    const resolved = resolvePeerAgent({ agent: "local/hc:t4jk" }, agents, "dev-mac/hc:t4jm");
    assert.equal(resolved?.key, "dev-mac/hc:t4jk");
    assert.equal(
      peerLabel({ id: "hc:1", sender: { agent: "local/hc:t4jk" }, alias: "t4jk" }, agents, "dev-mac/hc:t4jm"),
      "t4jk",
    );
    assert.equal(
      peerLabel({ id: "hc:2", sender: { agent: "local/hc:t4jk" } }, agents, "dev-mac/hc:t4jm"),
      "主开发",
    );

    // Strict ref with mismatched PID MUST NOT fall back to localId lookup!
    const spoofed = resolvePeerAgent(
      { agent: "dev-mac/hc:t4jk", programPid: 9999, sessionKey: "codex:wrong" },
      agents,
      "dev-mac/hc:t4jm",
    );
    assert.equal(spoofed, undefined);
  });

  it("PBT: 500 seeded round-trips & adversarial inputs for parseHcPeerEnvelope and resolveHcSenderAgentKey", () => {
    let seed = 0x51a7c3d1;
    const next = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed;
    };
    const alpha = "abcdefghijklmnopqrstuvwxyz0123456789_-";
    const randStr = (len: number) =>
      Array.from({ length: len }, () => alpha[next() % alpha.length]!).join("");

    for (let i = 0; i < 500; i += 1) {
      const from = i % 3 === 0 ? `dev${next() % 9}/hc:${randStr(4)}` : randStr(4 + (next() % 6));
      const body = `msg-${randStr(10 + (next() % 40))}\nline-${i}`;
      const quote = i % 2 === 0 ? '"' : "'";
      const envelope = `<hc from=${quote}${from}${quote}>${body}</hc>`;
      const parsed = parseHcPeerEnvelope(envelope);
      assert.ok(parsed, `round-trip failed at #${i}`);
      assert.equal(parsed.from, from);
      assert.equal(parsed.text, body);

      const resolvedKey = resolveHcSenderAgentKey(from, "dev-a");
      assert.ok(resolvedKey.includes("/") && resolvedKey.includes(":"), `canonical key expected: ${resolvedKey}`);

      // Mutating by prefixing human prose must NEVER parse as an envelope
      const prefaced = `用户说：${envelope}`;
      assert.equal(parseHcPeerEnvelope(prefaced), null);
    }
  });
});
