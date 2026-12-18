import assert from "node:assert/strict";
import test from "node:test";
import type { ConvEvent } from "@herdr-pocket/protocol";

interface ResolveHookResult {
  url: string;
  shortCircuit?: boolean;
}
interface RegisterHooksApi {
  registerHooks: (hooks: {
    resolve: (
      specifier: string,
      context: { parentURL?: string },
      nextResolve: (spec: string, ctx: { parentURL?: string }) => ResolveHookResult,
    ) => ResolveHookResult;
  }) => void;
}

const HOOK_KEY = "__hpMobileLongMsgBug7Hooks";

async function ensureMobileHooks(): Promise<void> {
  const g = globalThis as Record<string, unknown>;
  if (g[HOOK_KEY]) return;
  g[HOOK_KEY] = true;

  const modSpec = "node:module";
  const fsSpec = "node:fs";
  const urlSpec = "node:url";
  const { registerHooks } = (await import(modSpec)) as unknown as RegisterHooksApi;
  const { existsSync } = (await import(fsSpec)) as { existsSync: (p: string) => boolean };
  const { fileURLToPath } = (await import(urlSpec)) as { fileURLToPath: (u: URL) => string };
  const protoUrl = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;

  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "@herdr-pocket/protocol") {
        return nextResolve(protoUrl, context);
      }
      if (
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        !/\.[a-z0-9]+$/i.test(specifier) &&
        context.parentURL
      ) {
        const base = new URL(specifier, context.parentURL);
        for (const ext of [".ts", ".tsx"]) {
          const candidate = new URL(base.href + ext);
          if (existsSync(fileURLToPath(candidate))) {
            return nextResolve(candidate.href, context);
          }
        }
      }
      return nextResolve(specifier, context);
    },
  });
}

function buildLongSwarmPrompt(): string {
  return [
    "/swarm **需求清单**：",
    "1. **头像状态稳定**：切换会话与侧边栏时头像背景不闪烁；",
    "2. **引导流程**：完整走通初始化流程并记录服务端状态；",
    "3. **图标主题**：提供默认图标主题并支持二次定制；",
    "4. **文案约束**：保持界面文案简洁清晰，无多余调试文本；",
    "5. **好友协作网络**：支持多客户端私人助理互联、非对称加密传输与临时分享链接。这个功能可以先出设计稿评审；",
    "6. **动作链路插件**：规划决策模型插件并执行全量安全门与回归压测。",
  ].join("\n");
}

test("BUG-7-MOBILE-01: foldEvents defensively sanitizes leaked Antigravity skill/metadata tails and raw <USER_REQUEST> wrappers", async () => {
  await ensureMobileHooks();
  const { foldEvents } = await import("../src/lib/chatFold.ts");

  const prompt = buildLongSwarmPrompt();
  const head = prompt.slice(0, prompt.indexOf("这个功能可以先出设计稿评审") + 6);
  const leakedTail =
    "  chatter in `main` wakes every worker, exactly as if there were no channels.\n" +
    "</SKILL>\n</ADDITIONAL_METADATA>";

  const events: ConvEvent[] = [
    {
      id: "s0",
      session: "antigravity:mob-1",
      ts: 1_797_598_340_000,
      pos: "0",
      kind: "user_message",
      text: `${head}\n<truncated 21946 bytes>\n${leakedTail}`,
    },
    {
      id: "s1",
      session: "antigravity:mob-1",
      ts: 1_797_598_345_000,
      pos: "1",
      kind: "user_message",
      text: "<USER_REQUEST>\n/swarm 移动端校验\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n<SKILL>\nraw skill\n</SKILL>\n</ADDITIONAL_METADATA>",
    },
  ];

  const rows = foldEvents(events, "compact");
  const users = rows.filter((r) => r.type === "user");
  assert.equal(users.length, 2);
  assert.ok(users[0]!.text.startsWith(head.trim()));
  assert.ok(!users[0]!.text.includes("chatter in `main`"), "raw skill prose must never leak into mobile user bubble");
  assert.ok(!users[0]!.text.includes("</SKILL>"));
  assert.ok(!users[0]!.text.includes("</ADDITIONAL_METADATA>"));
  assert.equal(users[1]!.text, "/swarm 移动端校验");
});

test("BUG-7-MOBILE-02: mobileChatDedup reconciles middle-truncated /swarm and tail-clipped 200KB messages without splitting into 2 bubbles across ±24h/±1y skew", async () => {
  await ensureMobileHooks();
  const { foldEvents } = await import("../src/lib/chatFold.ts");
  const { reconcileMobilePendingSends } = await import("../src/lib/mobileChatDedup.ts");

  const swarmPrompt = buildLongSwarmPrompt();
  const head = swarmPrompt.slice(0, swarmPrompt.indexOf("这个功能可以先出设计稿评审") + 6);
  const leakedTail = "  chatter in `main` wakes every worker.\n</SKILL>\n</ADDITIONAL_METADATA>";

  const huge200k = `移动端超长需求：${"第一段结构化说明与多行代码块验证。\n".repeat(9000)}最终收尾标记。`;
  const clippedHuge = `${huge200k.slice(0, 64_000)}\n…`;

  const skewsMs = [-365 * 86_400_000, -86_400_000, 0, 86_400_000, 365 * 86_400_000];
  for (const skew of skewsMs) {
    const hostTs = 1_797_598_340_000;
    const phoneTs = hostTs + skew;

    const foldedCorrupt = foldEvents(
      [
        {
          id: "s0",
          session: "antigravity:mob-skew",
          ts: hostTs,
          pos: "10",
          kind: "user_message",
          text: `${head}\n<truncated 21946 bytes>\n${leakedTail}`,
        },
      ],
      "compact",
    );
    const pendingSwarm = {
      id: "p-swarm",
      text: swarmPrompt,
      ts: phoneTs,
      sentAt: phoneTs + 50,
      hostTs,
      baselinePos: 5,
      baselineIds: [] as string[],
      state: "sent" as const,
    };
    const resSwarm = reconcileMobilePendingSends(
      [pendingSwarm],
      foldedCorrupt,
      { status: "working", harness: "antigravity" },
      phoneTs + 2_000,
    );
    assert.equal(resSwarm.shown.length, 0, `skew=${skew}: truncated /swarm must not leave duplicate pending bubble`);
    assert.ok(resSwarm.echoes.has("s0"), `skew=${skew}: must bind echo to s0`);

    const foldedClipped = foldEvents(
      [
        {
          id: "s-huge",
          session: "antigravity:mob-huge",
          ts: hostTs,
          pos: "20",
          kind: "user_message",
          text: clippedHuge,
        },
      ],
      "compact",
    );
    const pendingHuge = {
      id: "p-huge",
      text: huge200k,
      ts: phoneTs,
      sentAt: phoneTs + 50,
      hostTs,
      baselinePos: 10,
      baselineIds: [] as string[],
      state: "sent" as const,
    };
    const resHuge = reconcileMobilePendingSends(
      [pendingHuge],
      foldedClipped,
      { status: "working", harness: "antigravity" },
      phoneTs + 2_000,
    );
    assert.equal(resHuge.shown.length, 0, `skew=${skew}: tail-clipped 200KB message must reconcile cleanly`);
    assert.ok(resHuge.echoes.has("s-huge"));
  }
});

test("BUG-7-MOBILE-03: preserves strict 1:1 repeat safety and rejects distinct long messages on mobile", async () => {
  await ensureMobileHooks();
  const { foldEvents } = await import("../src/lib/chatFold.ts");
  const { reconcileMobilePendingSends } = await import("../src/lib/mobileChatDedup.ts");

  const promptA = `移动端任务A：${"第一份完全独立的超长重构说明书，包含模块边界与验收清单。".repeat(20)}尾部A。`;
  const promptB = `移动端任务B：${"第二份完全不同的线上排障方案，聚焦缓存一致性与压测。".repeat(20)}尾部B。`;
  const hostTs = 1_797_598_400_000;

  const rowA = foldEvents(
    [
      {
        id: "s-a1",
        session: "antigravity:mob-safe",
        ts: hostTs,
        pos: "10",
        kind: "user_message",
        text: `${promptA.slice(0, 180)}\n…`,
      },
    ],
    "compact",
  );

  const resMismatch = reconcileMobilePendingSends(
    [{ id: "p-b", text: promptB, ts: hostTs, sentAt: hostTs + 50, hostTs, baselinePos: 5, baselineIds: [], state: "sent" }],
    rowA,
    { status: "working", harness: "antigravity" },
    hostTs + 1000,
  );
  assert.equal(resMismatch.shown.length, 1, "distinct long prompt B must not falsely match truncated row A");

  const resRepeat = reconcileMobilePendingSends(
    [
      { id: "p-a1", text: promptA, ts: hostTs, sentAt: hostTs + 50, hostTs, baselinePos: 5, baselineIds: [], state: "sent" },
      { id: "p-a2", text: promptA, ts: hostTs + 500, sentAt: hostTs + 550, hostTs: hostTs + 500, baselinePos: 5, baselineIds: [], state: "sent" },
    ],
    rowA,
    { status: "working", harness: "antigravity" },
    hostTs + 1000,
  );
  assert.deepEqual(
    resRepeat.shown.map((s) => s.id),
    ["p-a2"],
    "intentional repeat of long prompt must keep second send visible until second persisted row arrives",
  );
});

test("BUG-7-MOBILE-04: attachment placeholder + truncated long /swarm echo reconciles cleanly on mobile", async () => {
  await ensureMobileHooks();
  const { foldEvents } = await import("../src/lib/chatFold.ts");
  const { reconcileMobilePendingSends } = await import("../src/lib/mobileChatDedup.ts");

  const longBody = `/swarm ${"移动端附件加上超长消息截断回显去重验证，确保绝不分裂成两条用户气泡。".repeat(25)}收尾标记。`;
  const hostTs = 1_797_598_500_000;

  // Case A: `[Image #1]` + `deliveredText` vs persisted truncated body-only echo (`\n…`)
  const foldedEllipsis = foldEvents(
    [
      {
        id: "s-mob-att-1",
        session: "antigravity:mob-att",
        ts: hostTs,
        pos: "10",
        kind: "user_message",
        text: `${longBody.slice(0, 120)}\n…`,
      },
    ],
    "compact",
  );
  const resEn = reconcileMobilePendingSends(
    [
      {
        id: "p-att-en",
        text: `[Image #1]\n${longBody}`,
        pictures: ["file:///local/pic1.png"],
        deliveredText: `/tmp/img1.png\n${longBody}`,
        ts: hostTs,
        sentAt: hostTs + 50,
        hostTs,
        baselinePos: 5,
        baselineIds: [],
        state: "sent",
      },
    ],
    foldedEllipsis,
    { status: "working", harness: "antigravity" },
    hostTs + 1000,
  );
  assert.equal(resEn.shown.length, 0, "[Image #1] + truncated echo must reconcile on mobile");
  assert.ok(resEn.echoes.has("s-mob-att-1"));

  // Case B: `uploadedPaths` composed + persisted path-prefixed truncated skill-leaked echo
  const foldedPathTrunc = foldEvents(
    [
      {
        id: "s-mob-att-2",
        session: "antigravity:mob-att",
        ts: hostTs,
        pos: "11",
        kind: "user_message",
        text: `/tmp/img1.png\n${longBody.slice(0, 120)}\n<truncated 21946 bytes>\nchatter in \`main\`\n</SKILL>\n</ADDITIONAL_METADATA>`,
      },
    ],
    "compact",
  );
  const resComposed = reconcileMobilePendingSends(
    [
      {
        id: "p-att-zh",
        text: `[图片 #1]\n${longBody}`,
        pictures: ["file:///local/pic1.png"],
        uploadedPaths: ["/tmp/img1.png"],
        ts: hostTs,
        sentAt: hostTs + 50,
        hostTs,
        baselinePos: 5,
        baselineIds: [],
        state: "sent",
      },
    ],
    foldedPathTrunc,
    { status: "working", harness: "antigravity" },
    hostTs + 1000,
  );
  assert.equal(resComposed.shown.length, 0, "composed uploadedPaths + truncated skill-leaked echo must reconcile on mobile");
  assert.ok(resComposed.echoes.has("s-mob-att-2"));
});
