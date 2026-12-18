/**
 * Cross-package end-to-end regression suite for Bug #7:
 * Long message splitting into 2 bubbles/turns + Antigravity `<truncated N bytes>` and raw `<SKILL>` leakage.
 *
 * Exercises the full pipeline:
 *   Hostd (`terminal.send` -> `HcScreens.paste` -> `hydrateAntigravityEventsAsync` -> `toConvEvent`)
 *   -> Desktop (`foldConvEvents` -> `reconcileOutgoingSends` -> `interleaveOptimisticSends`)
 *   -> Mobile (`foldEvents` -> `reconcileMobilePendingSends` -> `interleaveMobileRows`)
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { ConvEvent } from "@herdr-pocket/protocol";

const HOOK_KEY = "__hpV0342LongMsgSplitBug7Hooks";

function ensureResolveHooks(): void {
  const g = globalThis as Record<string, unknown>;
  if (g[HOOK_KEY]) return;
  g[HOOK_KEY] = true;
  const protoUrl = new URL("../../packages/protocol/src/index.ts", import.meta.url).href;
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

test("BUG-7-E2E-01: full pipeline (hostd hydration + cleanEvent -> desktop & mobile fold + dedup) yields exactly 1 clean user bubble with zero <truncated> or <SKILL> leakage", async () => {
  ensureResolveHooks();
  const { hydrateAntigravityEventsAsync, toConvEvent } = await import("../../apps/hostd/src/uniflo.ts");
  const { foldConvEvents } = await import("../../apps/desktop/src/lib/chatFold.ts");
  const { interleaveOptimisticSends, reconcileOutgoingSends } = await import("../../apps/desktop/src/lib/chatQueueLogic.ts");
  const { foldEvents } = await import("../../apps/mobile/src/lib/chatFold.ts");
  const { reconcileMobilePendingSends } = await import("../../apps/mobile/src/lib/mobileChatDedup.ts");

  const root = mkdtempSync(join(tmpdir(), "pocket-bug7-e2e-"));
  try {
    const userPrompt = [
      "/swarm **综合需求清单**：",
      "1. 排查长消息发送后分裂成两条与正文截断乱码；",
      "2. 补齐大文本分片粘贴与背压流控，确保 50KB/200KB 消息单次完整送达；",
      "3. 补齐桌面端与移动端零魔法时间窗去重校验，覆盖极端时钟偏差；",
      "4. 确保技能模板与元数据标签永远不泄漏进用户气泡。",
      "",
      "```ts",
      "export function verifyLongPayload(text: string): number {",
      "  return new TextEncoder().encode(text).byteLength;",
      "}",
      "```",
      "补充：请完整保留所有中文段落、列表编号与代码块内容。".repeat(24),
    ].join("\n");

    const skillBody = `${"Coordinator instructions for parallel workers.\n".repeat(450)}  chatter in \`main\` wakes every worker.\n- **A worker can run out of quota.** Switch model cleanly.`;
    const fullContent = [
      "<USER_REQUEST>",
      userPrompt,
      "</USER_REQUEST>",
      "<ADDITIONAL_METADATA>",
      "The current local time is: 2026-12-18T20:52:20+08:00.",
      `<SKILL>\n${skillBody}</SKILL>`,
      "</ADDITIONAL_METADATA>",
      "<USER_SETTINGS_CHANGE>",
      "The user changed setting `Model Selection` from None to Gemini 4 Neon (XHigh).",
      "</USER_SETTINGS_CHANGE>",
    ].join("\n");

    const dir = join(root, "brain", "conv-e2e-bug7", ".system_generated", "logs");
    mkdirSync(dir, { recursive: true });
    const compactPath = join(dir, "transcript.jsonl");
    const fullPath = join(dir, "transcript_full.jsonl");
    writeFileSync(compactPath, "{}\n", "utf8");
    writeFileSync(
      fullPath,
      `${JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", content: fullContent })}\n`,
      "utf8",
    );

    const unifloRaw: ConvEvent & Record<string, unknown> = {
      id: "s0",
      session: "antigravity:conv-e2e-bug7",
      ts: 1_797_598_340_000,
      pos: "0",
      kind: "user_message",
      text: `${userPrompt.slice(0, 720)}\n<truncated 21946 bytes>\n${skillBody.slice(-260)}</SKILL>\n</ADDITIONAL_METADATA>`,
    };

    // 1. Hostd hydrates & converts
    const hydrated = await hydrateAntigravityEventsAsync("antigravity:conv-e2e-bug7", [unifloRaw], compactPath, root);
    const convEvents = hydrated.map(toConvEvent).filter((e): e is ConvEvent => e !== null);
    assert.equal(convEvents.length, 1);
    assert.equal(convEvents[0]!.kind, "user_message");
    if (convEvents[0]!.kind === "user_message") {
      assert.equal(convEvents[0]!.text, userPrompt);
    }

    // 2. Desktop folds & reconciles -> strictly 1 user bubble, 0 duplicate optimistic bubbles
    const hostTs = 1_797_598_340_000;
    const desktopRows = foldConvEvents(convEvents, "compact");
    const desktopSend = {
      id: "desk-1",
      text: userPrompt,
      attachedCount: 0,
      ts: hostTs + 86_400_000, // +24h clock skew
      hostTs,
      baselineRowIds: [] as string[],
      state: "sent" as const,
    };
    const desktopRec = reconcileOutgoingSends([desktopSend], desktopRows, "working", desktopSend.ts + 1_500);
    assert.deepEqual(desktopRec.matchedIds, ["desk-1"]);
    assert.equal(desktopRec.unmatched.length, 0);
    const desktopTimeline = interleaveOptimisticSends(desktopRows, desktopRec.unmatched, desktopRec.claimedRowIds);
    assert.equal(desktopTimeline.length, 1);
    assert.equal(desktopTimeline[0]!.kind, "row");
    if (desktopTimeline[0]!.kind === "row" && desktopTimeline[0]!.row.kind === "user") {
      assert.equal(desktopTimeline[0]!.row.text, userPrompt);
    }

    // 3. Mobile folds & reconciles -> strictly 1 user bubble, 0 duplicate pending bubbles
    const mobileRows = foldEvents(convEvents, "compact");
    const mobilePending = {
      id: "mob-1",
      text: userPrompt,
      ts: hostTs - 86_400_000, // -24h clock skew
      sentAt: hostTs - 86_400_000 + 50,
      hostTs,
      baselineIds: [] as string[],
      state: "sent" as const,
    };
    const mobileRec = reconcileMobilePendingSends(
      [mobilePending],
      mobileRows,
      { status: "working", harness: "antigravity" },
      mobilePending.ts + 1_500,
    );
    assert.equal(mobileRec.shown.length, 0);
    assert.ok(mobileRec.echoes.has("s0"));
    assert.equal(mobileRows.length, 1);
    assert.equal(mobileRows[0]!.type, "user");
    if (mobileRows[0]!.type === "user") {
      assert.equal(mobileRows[0]!.text, userPrompt);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
