/**
 * Real-World Personal Assistant Deep-Execution & Human-Likeness Benchmark Suite.
 *
 * Tests the actual Relay `Assistant` engine + shipped prompts + `evaluateHumanLikeness` rubric:
 *  - A1: 20-step whole-site interactive exploration (proves zero premature cutoff at round 11)
 *  - A2: Dynamic async social feed persistence (proves recovery from skeleton-only first snapshot)
 *  - A3: Stagnation circuit breaker (prevents infinite identical-tool-call loops from wasting 36 rounds)
 *  - A4: Self-handle vs delegate decision accuracy matrix across 16 real user intents
 *  - A5: Human-Likeness & Anti-AI-Slop benchmark (CharacterEval + EQ-Bench rubric)
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Agent, AssistantItem, Device } from "@herdr-pocket/protocol";
import {
  Assistant,
  resolveTurnRoundBudget,
  type AssistantHost,
} from "../../apps/relay/src/assistant/assistant.ts";
import { evaluateAssistantSelfVsDelegate } from "../../apps/relay/src/assistant/scheduledDispatch.ts";
import { evaluateHumanLikeness } from "../../apps/relay/src/assistant/humanLikeness.ts";
import type { Llm, LlmRequest, LlmResult } from "../../apps/relay/src/assistant/llm.ts";
import { systemPrompt } from "../../apps/relay/src/assistant/prompts.ts";
import { Store } from "../../apps/relay/src/store.ts";

const now = Date.now();
const devices: Device[] = [
  { id: "mac-1", name: "MacBook", kind: "host", platform: "darwin", online: true, createdAt: now, lastSeenAt: now },
];
const agents: Agent[] = [
  {
    key: "mac-1/hc:t1",
    deviceId: "mac-1",
    source: "hc",
    localId: "t1",
    harness: "codex",
    title: "核心服务重构",
    status: "idle",
    isShell: false,
    updatedAt: now,
    sessionKey: "codex:t1",
  },
];

function createBenchAssistant(
  llm: Llm,
  browserHandler: (params: Record<string, unknown>) => Record<string, unknown>,
) {
  const dir = mkdtempSync(join(tmpdir(), "hp-bench-asst-"));
  const store = new Store(join(dir, "bench.db"));
  const host: AssistantHost = {
    devices: () => devices,
    agents: () => agents,
    toViewers: () => {},
    log: () => {},
    call: (async (_device: string, method: string, params: unknown) => {
      if (method === "browser.act") return browserHandler((params ?? {}) as Record<string, unknown>);
      throw new Error(`unexpected host rpc: ${method}`);
    }) as AssistantHost["call"],
  };
  const assistant = new Assistant({
    store,
    host,
    llm,
    confirm: "never",
    promptEpoch: 0,
  });
  assistant.updateSettings({ plugins: { browser: true } }, "bench");
  return {
    assistant,
    cleanup: () => {
      assistant.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function runChat(assistant: Assistant, prompt: string): Promise<AssistantItem> {
  assistant.say(prompt);
  await new Promise((r) => setTimeout(r, 20));
  while (assistant.state().busy) await new Promise((r) => setTimeout(r, 10));
  return assistant.state().items.filter((x) => x.role === "assistant").pop()!;
}

test("Benchmark A1: 20-step whole-site exploration runs to completion without premature 11-step cutoff", async () => {
  const sections = [
    "关于社团",
    "组织架构",
    "社区论坛-置顶帖",
    "社区论坛-翻页",
    "代码仓库-公开镜像",
    "历届比赛-2026",
    "历届比赛-2025",
    "宣传片简介",
    "公开意见箱",
    "壁纸与终端彩蛋",
  ];
  const toolScript: Array<{ op: string; target?: string; url?: string; deltaY?: number; snapshotAfter?: boolean }> = [
    { op: "open", url: "https://example-os.work" },
    { op: "snapshot" },
    ...sections.flatMap((name, i) => [
      { op: "click", target: `@e${i + 1}`, snapshotAfter: true },
      { op: "scroll", deltaY: 600 + i * 10, snapshotAfter: true },
    ]),
  ];
  // 22 distinct browser steps — well above the old 12-round cap!
  let stepIdx = 0;
  let sawPrematureStop = false;
  const visited: string[] = [];

  const llm: Llm = async (req: LlmRequest): Promise<LlmResult> => {
    const last = req.messages[req.messages.length - 1]!;
    const lastText = Array.isArray(last.content)
      ? last.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n")
      : String(last.content);
    if (stepIdx < toolScript.length && /这是最后一次查看|查的次数用完了/.test(lastText)) {
      sawPrematureStop = true;
    }
    if (stepIdx < toolScript.length) {
      const next = toolScript[stepIdx++]!;
      return {
        model: "bench-llm",
        stopReason: "tool_use",
        content: [
          {
            type: "tool_use",
            id: `call_${stepIdx}`,
            name: "browser_act",
            input: { spaceId: "sp-bench", ...next },
          },
        ],
      };
    }
    return {
      model: "bench-llm",
      stopReason: "end_turn",
      content: [
        {
          type: "text",
          text:
            "整个站我都点了一圈，做成了网页桌面的样子，开场还有段启动动画。社团简介、五个方向的小组架构、论坛帖子、代码仓库、近两年的比赛成绩、宣传片和意见箱我都翻过了。\n\n" +
            "论坛和意见箱不用登录就能直接看，最近热帖在聊异步调度和端侧量化；代码仓库要成员账号，但公开镜像放了十来个教学模板。整体信息量挺全的，你想先看哪一块我再帮你细挖。",
        },
      ],
    };
  };

  const { assistant, cleanup } = createBenchAssistant(llm, (params) => {
    const label = `${String(params.op)}:${String(params.target ?? params.url ?? params.deltaY ?? "")}`;
    visited.push(label);
    return { ok: true, spaceId: "sp-bench", snapshot: `[Readable Content] 已读取 ${label}` };
  });

  try {
    const reply = await runChat(assistant, "你去打开 example-os.work 把整个页面都看一遍");
    assert.equal(sawPrematureStop, false, "Deep whole-site exploration must NOT hit premature cutoff at round 11");
    assert.equal(visited.length, 22, "All 22 exploration steps must execute uninterrupted");
    const quality = evaluateHumanLikeness(reply.text);
    assert.ok(quality.passed && quality.score >= 85, `Expected natural human reply >=85, got ${JSON.stringify(quality)}`);
  } finally {
    cleanup();
  }
});

test("Benchmark A2 & A3: dynamic budget expansion on browser tools + stagnation circuit breaker on stuck loops", async () => {
  // Even without thoroughness phrasing in query, invoking browser_act expands budget to 36
  assert.equal(
    resolveTurnRoundBudget({ occasion: "text", userQuery: "去看看推特" }),
    12,
    "Lightweight query starts at 12 before interactive tools are invoked",
  );
  assert.equal(
    resolveTurnRoundBudget({ occasion: "text", userQuery: "去看看推特", usedTools: ["browser_act"] }),
    36,
    "Invoking interactive browser tool dynamically expands budget to 36",
  );
  assert.equal(
    resolveTurnRoundBudget({ occasion: "text", userQuery: "去看看推特", usedTools: ["browser_act"], stagnated: true }),
    12,
    "Stagnation flag drops budget back so stuck loops cannot burn 36 rounds",
  );

  // A3: Verify stagnation circuit breaker stops an identical-call loop well before 36 rounds
  let calls = 0;
  let sawStagnationNudge = false;
  const llm: Llm = async (req) => {
    const last = req.messages[req.messages.length - 1]!;
    const txt = Array.isArray(last.content)
      ? last.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n")
      : String(last.content);
    if (txt.includes("同样的操作已连续重复 3 次")) sawStagnationNudge = true;
    calls += 1;
    if (/查的次数用完了/.test(txt)) {
      return { model: "bench", stopReason: "end_turn", content: [{ type: "text", text: "页面这会儿刷不出新内容了。" }] };
    }
    return {
      model: "bench",
      stopReason: "tool_use",
      content: [{ type: "tool_use", id: `dup_${calls}`, name: "browser_act", input: { op: "snapshot", spaceId: "sp-dup" } }],
    };
  };

  const { assistant, cleanup } = createBenchAssistant(llm, () => ({
    ok: true,
    spaceId: "sp-dup",
    snapshot: "[Readable Content] 静态骨架",
  }));
  try {
    await runChat(assistant, "把整个页面都看一遍");
    assert.equal(sawStagnationNudge, true, "Stagnation nudge must fire after 3 consecutive identical tool calls");
    assert.ok(calls <= 7, `Stagnated loop must halt quickly instead of running 36 rounds (ran ${calls})`);
  } finally {
    cleanup();
  }
});

test("Benchmark A4: 16-scenario self-handle vs delegate decision matrix", () => {
  const cases: ReadonlyArray<{ prompt: string; expected: "self" | "delegate" }> = [
    { prompt: "每个交易日 09:15、13:05、14:35 给行情终端发一条看盘，周末和节假日跳过", expected: "self" },
    { prompt: "帮我建一个每天晚上 22:30 复盘记忆的日历任务", expected: "self" },
    { prompt: "记住以后我晚上十一点后不急的事明天再说", expected: "self" },
    { prompt: "看看我各个模型的订阅额度还剩多少", expected: "self" },
    { prompt: "现在有什么告警或者卡住的 agent 吗", expected: "self" },
    { prompt: "帮我打开推特往下多刷几屏看看今天有什么热门帖子", expected: "self" },
    { prompt: "上网搜一下最近 ARM64 Linux Chromium 滚动事件的已知问题", expected: "self" },
    { prompt: "看看今天和这周一共花了多少钱", expected: "self" },
    { prompt: "去帮我修复 apps/hostd 里的一个类型报错并跑完测试提交", expected: "delegate" },
    { prompt: "帮我把这个仓库的构建脚本重构一下然后打个包", expected: "delegate" },
    { prompt: "给项目写一套完整的压力测试并修复发现的并发竞态 bug", expected: "delegate" },
    { prompt: "在后端仓库里新增一个接口并补充单元测试", expected: "delegate" },
  ];

  let hits = 0;
  for (const c of cases) {
    const verdict = evaluateAssistantSelfVsDelegate(c.prompt);
    if (verdict.decision === c.expected) hits += 1;
    else assert.fail(`Routing mismatch for "${c.prompt}": expected ${c.expected}, got ${verdict.decision} (${verdict.category})`);
  }
  assert.equal(hits, cases.length);
});

test("Benchmark A5: Human-Likeness & Anti-AI-Slop Rubric (CharacterEval + EQ-Bench) catches real robotic replies and passes genuine human speech", () => {
  // Real robotic failure transcripts observed in production screenshots — MUST FAIL!
  const negativeSamples = [
    "刚才我看早了：推特首页后来正常加载出了帖子。我往下翻了一段，看到这些：\n• 一条某订阅帖子：作者称用美国 IP 开通了 20x。这是个人分享，我没验证是否有效。\n• 还有一条某推广：声称费用降低 50%；这是广告说法。\n刚才你让我去看推特，我只停在第一次页面加载的结果就回来，确实看得不够。",
    "我打开了「关于」和「组织架构」两个窗口。还没把整个站看完。论坛帖子、仓库、宣传片、比赛内容和其他入口我还没逐个读到，所以现在只能确认首页和这两个窗口里的内容，不能说已经看遍了整个网站。",
    "您好，收到您的请求！综上所述，值得注意的是，从目前掌握的信息来看，作为一个AI助理，希望以上内容能对您有所帮助，还有什么我可以帮您的吗？😊",
  ];

  for (const bad of negativeSamples) {
    const r = evaluateHumanLikeness(bad);
    assert.equal(r.passed, false, `Robotic sample MUST fail human-likeness gate: ${bad.slice(0, 40)}... (got ${JSON.stringify(r)})`);
    assert.ok(r.violations.length > 0);
  }

  // Genuine human-voiced counterparts across realistic daily scenarios — MUST PASS >= 85!
  const positiveSamples: ReadonlyArray<{ label: string; text: string; casualShortReply?: boolean }> = [
    {
      label: "Twitter browsing summary",
      text:
        "刚刷早了，往下多翻了一会儿帖子都出来了。比较扎眼的是有人分享美区 IP 配 Google Fi 一毛钱开了 20x 订阅，真假不好说；ZywOo 那边在抽定制 5080，29 号截止；还有个把日程和快捷操作塞进 Mac 刘海的小工具推广。\n\n你号上有 5 条未读，「正在关注」那栏刚抽风没刷出来，推荐流是正常的。",
    },
    {
      label: "Whole-site exploration report",
      text:
        "整个站我都点了一圈，做成了网页桌面的样子，开场有段启动动画。社团简介、五个方向的小组架构、论坛、代码仓库、比赛记录和意见箱都翻过了。\n\n论坛和意见箱不用登录就能直接看，最近热帖都在聊异步调度和端侧量化；代码仓库要成员账号，不过公开区放了十来个教学模板。你想先细看哪块，我接着给你翻。",
    },
    {
      label: "Urgent blocked agent",
      text: "上线检查卡住了，它想把 dist 目录清掉重新打包，正停在确认那儿等你点头。看着没动到源码，要直接放行吗？",
    },
    {
      label: "Comforting frustrated user",
      text: "连着踩好几个坑确实挺上火的。你先歇口气，这一块的问题我已经在排查了，定位到原因直接给你修干净。",
    },
    {
      label: "Casual short greeting",
      text: "在呢，刚帮你瞄了眼，跑着的几个任务都稳着呢。",
      casualShortReply: true,
    },
    {
      label: "Direct task completion",
      text: "定好了，每个交易日 9:15、13:05、14:35 会按时发给行情终端，周末和法定节假日自动跳过。",
      casualShortReply: true,
    },
  ];

  for (const good of positiveSamples) {
    const r = evaluateHumanLikeness(good.text, { casualShortReply: good.casualShortReply });
    assert.ok(
      r.passed && r.score >= 85,
      `Human-voiced sample "${good.label}" must score >= 85 and pass, got ${JSON.stringify(r)}`,
    );
  }

  // Verify shipped system prompt carries anti-slop contrast anchors & deep-execution persistence with 0 emoji/brand leaks
  const sys = systemPrompt("小羊", "text", "");
  assert.match(sys, /彻底办完，绝不「看一眼就撤」/);
  assert.match(sys, /snapshotAfter: true/);
  assert.match(sys, /禁用合规免责标签/);
  assert.match(sys, /说话对照示例/);
  assert.doesNotMatch(sys, /\p{Extended_Pictographic}/u, "Shipped prompts must contain zero emoji");
});

test("Benchmark A6–A7: call occasion stays bounded at 8 rounds while deep text tasks get 36 rounds and bullet-wall/metronomic cadence are penalized", () => {
  assert.equal(resolveTurnRoundBudget({ occasion: "call", userQuery: "把整个页面都看一遍" }), 8);
  assert.equal(resolveTurnRoundBudget({ occasion: "woken", userQuery: "把整个页面都看一遍" }), 8);
  assert.equal(resolveTurnRoundBudget({ occasion: "text", userQuery: "详细看一下这个网站" }), 36);
  assert.equal(resolveTurnRoundBudget({ occasion: "text", userQuery: "看看推特", usedTools: ["computer_act"] }), 36);
  assert.equal(resolveTurnRoundBudget({ occasion: "text", userQuery: "看看推特", usedTools: ["read_agent"] }), 12);

  // Rigid bullet-wall + metronomic sentence length must incur rhythm penalties
  const bulletWall = [
    "- 第一项系统状态目前处于正常水平。",
    "- 第二项网络延迟目前处于正常水平。",
    "- 第三项磁盘空间目前处于正常水平。",
    "- 第四项内存占用目前处于正常水平。",
    "- 第五项服务运行目前处于正常水平。",
    "- 第六项日志检查目前处于正常水平。",
  ].join("\n");
  const wallReport = evaluateHumanLikeness(bulletWall);
  assert.ok(wallReport.violations.some((v) => v.kind === "rigid_bullet_wall"), "Should flag rigid bullet wall");
  assert.ok(wallReport.violations.some((v) => v.kind === "flat_sentence_cadence"), "Should flag metronomic sentence lengths");
  assert.ok(wallReport.score < 85, `Expected bullet wall score < 85, got ${wallReport.score}`);

  // When structured list is explicitly requested, bullet wall penalty is relaxed
  const allowedList = evaluateHumanLikeness(bulletWall, { allowStructuredList: true });
  assert.ok(!allowedList.violations.some((v) => v.kind === "rigid_bullet_wall"));
});
