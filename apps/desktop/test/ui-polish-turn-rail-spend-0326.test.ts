import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import {
  parseHcPeerEnvelope,
  resolvePeerAgent,
  type ConvEvent,
  type HostUsageResult,
  type UsageRow,
} from "@herdr-pocket/protocol";
import { foldConvEvents } from "../src/lib/chatFold.ts";
import { foldEvents as foldMobileEvents } from "../../mobile/src/lib/chatFold.ts";
import { aggregateMultiHostUsage, type HostUsageEntry } from "../src/lib/hostUsageStore.ts";

registerHooks({
  load(url, context, nextLoad) {
    if (!url.endsWith(".tsx")) return nextLoad(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});

const { extractChatTurnRailItems } = await import("../src/components/ChatTurnRail.tsx");
const { compactUsageWindowLabel } = await import("../src/components/AgentUsageCard.tsx");
const { formatSpendUsd } = await import("../src/components/SpendOverviewPanel.tsx");

const DESKTOP_ROOT = resolve(import.meta.dirname, "..");

function makeUsageRow(key: string, label: string, costUsd: number, sessions = 1): UsageRow {
  return {
    key,
    label,
    sessions,
    steps: sessions * 5,
    prompts: sessions * 2,
    input: 100_000,
    output: 15_000,
    cacheRead: 200_000,
    cacheWrite: 10_000,
    costUsd,
  };
}

describe("v0.3.26-beta.2: Desktop + Mobile <hc> fallback, TurnRail v2, Usage Labels & API Spend", () => {
  it("folds raw <hc from=...> user_message into left peer rows on BOTH Desktop and Mobile", () => {
    const events: ConvEvent[] = [
      {
        kind: "user_message",
        id: "u1",
        ts: 1000,
        session: "s1",
        text: '<hc from="t4jk">请核对发版包哈希</hc>',
      },
      {
        kind: "assistant_message",
        id: "a1",
        ts: 2000,
        session: "s1",
        text: "收到，已经核对 SHA-256 一致。",
      },
      {
        kind: "user_message",
        id: "u2",
        ts: 3000,
        session: "s1",
        text: "普通用户消息，提到 <hc from=\"t4jk\">标签</hc> 也不该误判",
      },
    ];

    const deskRows = foldConvEvents(events, "standard");
    assert.equal(deskRows[0]?.kind, "peer");
    if (deskRows[0]?.kind === "peer") {
      assert.equal(deskRows[0].messages[0]?.text, "请核对发版包哈希");
      assert.equal(deskRows[0].peer.alias, "t4jk");
    }
    const deskUser = deskRows.find((r) => r.kind === "user");
    assert.ok(deskUser && deskUser.kind === "user");
    assert.match(deskUser.text, /普通用户消息/);

    const mobileRows = foldMobileEvents(events, "normal");
    assert.equal(mobileRows[0]?.type, "peer");
    if (mobileRows[0]?.type === "peer") {
      assert.equal(mobileRows[0].messages[0]?.text, "请核对发版包哈希");
    }
    const mobileUser = mobileRows.find((r) => r.type === "user");
    assert.ok(mobileUser && mobileUser.type === "user");
    assert.match(mobileUser.text, /普通用户消息/);
  });

  it("extractChatTurnRailItems captures prompt + response excerpts + tool fallback across long sessions", () => {
    const events: ConvEvent[] = [];
    for (let i = 1; i <= 40; i += 1) {
      events.push({
        kind: "user_message",
        id: `u-${i}`,
        ts: i * 1000,
        session: "s-long",
        text: i % 5 === 0 ? `<hc from="t4gj">协作任务 #${i}</hc>` : `用户提问 #${i}`,
      });
      events.push({
        kind: "assistant_message",
        id: `a-${i}`,
        ts: i * 1000 + 500,
        session: "s-long",
        text: `回复内容 #${i}：已完成检查并验证通过。`,
      });
    }
    const rows = foldConvEvents(events, "standard");
    const turns = extractChatTurnRailItems(rows);
    assert.equal(turns.length, 40, "must preserve all turns inside scrollable track without slicing at 28");
    assert.equal(turns[0]?.kind, "user");
    assert.match(turns[0]?.preview ?? "", /用户提问 #1/);
    assert.match(turns[0]?.responsePreview ?? "", /回复内容 #1/);
    assert.equal(turns[4]?.kind, "peer");
    assert.match(turns[4]?.label ?? "", /t4gj/);
    assert.match(turns[4]?.responsePreview ?? "", /回复内容 #5/);
  });

  it("compactUsageWindowLabel keeps every provider window label single-line and crisp", () => {
    assert.equal(compactUsageWindowLabel("5h窗口 · Claude/GPT"), "5h");
    assert.equal(compactUsageWindowLabel("周额度 · Claude/GPT"), "周");
    assert.equal(compactUsageWindowLabel("5 小时滑动窗口"), "5h");
    assert.equal(compactUsageWindowLabel("7 天周额度"), "周");
    assert.equal(compactUsageWindowLabel("30 天月度额度"), "月");
    assert.equal(compactUsageWindowLabel("24h 日额度"), "日");
    assert.equal(compactUsageWindowLabel("Pro 模型"), "Pro");
    assert.equal(compactUsageWindowLabel("Flash 模型"), "Flash");

    // PBT: labels must never retain redundant `·` suffix or wrap-prone slashes
    const samples = [
      "5h窗口 · Claude/GPT",
      "周额度 · Gemini/Pro",
      "5 小时窗口 · OpenAI",
      "7 天窗口 · Anthropic",
      "30 天月额度 · Copilot",
      "Pro 模型 · Gemini",
    ];
    for (const s of samples) {
      const out = compactUsageWindowLabel(s);
      assert.ok(out.length > 0 && out.length <= 8, `label too long: ${s} -> ${out}`);
      assert.ok(!out.includes("·"), `must strip middle-dot suffix: ${out}`);
    }
  });

  it("aggregateMultiHostUsage merges projects, harnesses, and chronological days across hosts cleanly", () => {
    const resA: HostUsageResult = {
      window: "7d",
      fetchedAt: 1000,
      available: true,
      hostId: "h1",
      hostName: "MacBook",
      total: makeUsageRow("total", "total", 12.5, 5),
      byHarness: [makeUsageRow("claude", "claude", 8.0, 3), makeUsageRow("dsh", "dsh", 4.5, 2)],
      byProject: [makeUsageRow("/w/app", "app", 10.0, 4), makeUsageRow("/w/docs", "docs", 2.5, 1)],
      byModel: [makeUsageRow("claude-opus", "claude-opus", 8.0, 3)],
      byDay: [makeUsageRow("2026-12-12", "2026-12-12", 5.0, 2), makeUsageRow("2026-12-11", "2026-12-11", 7.5, 3)],
    };
    const resB: HostUsageResult = {
      window: "7d",
      fetchedAt: 2000,
      available: true,
      hostId: "h2",
      hostName: "Linux",
      total: makeUsageRow("total", "total", 3.5, 2),
      byHarness: [makeUsageRow("dsh", "dsh", 3.5, 2)],
      byProject: [makeUsageRow("/srv/app", "app", 3.5, 2)],
      byModel: [makeUsageRow("deepseek-r1", "deepseek-r1", 3.5, 2)],
      byDay: [makeUsageRow("2026-12-12", "2026-12-12", 3.5, 2)],
    };
    const byKey: Record<string, HostUsageEntry> = {
      "h1::7d": { result: resA, loading: false, loaded: true, unsupported: false, updatedAt: 1000 },
      "h2::7d": { result: resB, loading: false, loaded: true, unsupported: false, updatedAt: 2000 },
    };

    const agg = aggregateMultiHostUsage(
      [
        { id: "h1", name: "MacBook" },
        { id: "h2", name: "Linux" },
      ],
      "7d",
      byKey,
    );
    assert.equal(agg.available, true);
    assert.equal(agg.total.costUsd, 16);
    assert.equal(agg.byProject[0]?.label, "app");
    assert.equal(agg.byProject[0]?.costUsd, 13.5);
    assert.equal(agg.byHarness[0]?.key, "claude");
    assert.equal(agg.byHarness[1]?.costUsd, 8);
    assert.deepEqual(
      agg.byDay.map((d) => d.key),
      ["2026-12-11", "2026-12-12"],
      "days must be sorted chronologically",
    );
    assert.equal(agg.byDay[1]?.costUsd, 8.5);
    assert.equal(formatSpendUsd(16), "$16.0");
    assert.equal(formatSpendUsd(2.345), "$2.35");
    assert.equal(formatSpendUsd(0.004), "$0.004");
  });

  it("source guardrails: zero native controls, zero :has(, all 4 switches, Copy+Rewind & right-gutter rail", async () => {
    const expSrc = readFileSync(resolve(DESKTOP_ROOT, "src/views/settings/ExperimentalPane.tsx"), "utf8");
    const { ExperimentalPane } = await import("../src/views/settings/ExperimentalPane.tsx");
    const { MachinesGraduatedSection } = await import("../src/views/settings/MachinesGraduatedSection.tsx");
    const { LookGraduatedControls } = await import("../src/views/settings/LookGraduatedControls.tsx");
    const { clientConfigStore, setConfig } = await import("../src/lib/config.ts");
    const previous = clientConfigStore.get();
    const controls = [
      [MachinesGraduatedSection, "machines-hrp-auto-collab-switch", "hrpAutoCollab"],
      [MachinesGraduatedSection, "machines-swarm-hive-switch", "swarmHiveView"],
      [MachinesGraduatedSection, "machines-dsh-tui-switch", "dshTuiAdapter"],
      [LookGraduatedControls, "look-chat-turn-rail-switch", "chatTurnRail"],
    ] as const;
    try {
      for (const [Section, id, key] of controls) {
        for (const enabled of [false, true]) {
          await setConfig(`experimental.${key}`, enabled);
          const buttons = renderToStaticMarkup(createElement(Section)).match(/<button\b[^>]+>/g) ?? [];
          const toggle = buttons.find(tag => tag.includes(`data-testid="${id}"`));
          assert.ok(toggle, id);
          assert.match(toggle, /role="switch"/);
          assert.ok(toggle.includes(`aria-checked="${enabled}"`), key);
          assert.doesNotMatch(toggle, /\sdisabled\b/);
        }
      }
      const experimental = renderToStaticMarkup(createElement(ExperimentalPane));
      assert.doesNotMatch(experimental, /exp-(hrp|swarm|dsh|chat-turn|graduated)-/);
    } finally {
      for (const [, , key] of controls) await setConfig(`experimental.${key}`, previous.config.experimental[key]);
      clientConfigStore.set(previous);
    }

    const railSrc = readFileSync(resolve(DESKTOP_ROOT, "src/components/ChatTurnRail.tsx"), "utf8");
    assert.ok(railSrc.includes("<button"), "ChatTurnRail ticks must be clickable <button> elements");
    assert.ok(railSrc.includes("onBeforeJump"), "ChatTurnRail must release stick-to-bottom before jumping");

    const chatCss = readFileSync(resolve(DESKTOP_ROOT, "src/styles/chat-tools.css"), "utf8");
    assert.ok(chatCss.includes(".chat-scroll-wrap.has-turn-rail .chat-scroll"), "must reserve right gutter");
    assert.ok(chatCss.includes("pointer-events: none"), "hover preview tooltip must not block clicks");
    assert.ok(chatCss.includes("user-select: text"), "user bubbles must allow comfortable text selection");

    const timelineSrc = readFileSync(resolve(DESKTOP_ROOT, "src/components/ChatTimeline.tsx"), "utf8");
    assert.ok(timelineSrc.includes('aria-label="复制消息"'), "UserRow must provide Copy button");
    assert.ok(timelineSrc.includes('aria-label="回退到此处"'), "UserRow must preserve Rewind button");
    assert.ok(timelineSrc.includes("user-msg-action-sep"), "Copy and Rewind must be visually separated");

    const spendSrc = readFileSync(resolve(DESKTOP_ROOT, "src/components/SpendOverviewPanel.tsx"), "utf8");
    for (const src of [expSrc, railSrc, spendSrc]) {
      assert.equal(/<select[\s>]|type=["']checkbox["']|window\.confirm/.test(src), false, "no native controls");
    }
  });

  it("mutation verification: mutated parsers/labelers/resolvers are 100% killed", () => {
    // Mutant 1: loose <hc> regex that accepts embedded tags inside prose
    const looseParse = (s: string) => {
      const m = /<hc\s+from="([^"]+)">([\s\S]*?)<\/hc>/.exec(s);
      return m ? { from: m[1], text: m[2] } : null;
    };
    const proseWithHc = '请帮我修 <hc from="t4jk">标签</hc>';
    assert.equal(parseHcPeerEnvelope(proseWithHc), null);
    assert.notEqual(looseParse(proseWithHc), null, "Mutant 1 killed");

    // Mutant 2: raw window label without stripping provider suffix
    const identityLabel = (s: string) => s;
    assert.equal(compactUsageWindowLabel("5h窗口 · Claude/GPT"), "5h");
    assert.notEqual(identityLabel("5h窗口 · Claude/GPT"), "5h", "Mutant 2 killed");

    // Mutant 3: resolver ignoring programPid mismatch
    const laxResolve = (ref: { agent: string }, agents: Record<string, { key: string }[]>) =>
      Object.values(agents).flat().find((a) => a.key === ref.agent);
    const liveAgents = {
      d1: [{ key: "d1/hc:a1", localId: "a1", deviceId: "d1", source: "hc" as const, status: "idle" as const, programPid: 100 }],
    };
    assert.equal(resolvePeerAgent({ agent: "d1/hc:a1", programPid: 999 }, liveAgents), undefined);
    assert.notEqual(laxResolve({ agent: "d1/hc:a1" }, liveAgents), undefined, "Mutant 3 killed");
  });
});
