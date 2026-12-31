import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { ConvEvent } from "@herdr-pocket/protocol";

const nodeModule = "node:module";
const { registerHooks } = await import(nodeModule);
const protocolUrl = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;
const hooks = registerHooks({
  resolve(id: string, ctx: object, next: (id: string, ctx: object) => { url: string }) {
    if (id === "@herdr-pocket/protocol") return next(protocolUrl, ctx);
    try {
      return next(id, ctx);
    } catch (err) {
      if ((id.startsWith("./") || id.startsWith("../")) && !/\.[a-z]+$/i.test(id)) {
        return next(`${id}.ts`, ctx);
      }
      throw err;
    }
  },
});
const { formatTurnDiffBadgeText, TURN_DIFF_MINUS_SIGN } = await import("@herdr-pocket/protocol");
const { foldEvents } = await import("../src/lib/chatFold.ts");
const { computeMobileTurnDiffByAnchorRow, mobileChangeKindLabel } = await import("../src/lib/mobileTurnDiff.ts");
hooks.deregister();

const EMOJI_RE = /\p{Extended_Pictographic}/u;

describe("Mobile b32 zero-RPC turn diff badge computation", () => {
  test("computes per-turn +N -M file stats from folded mobile rows and anchors onto final reply row", () => {
    const events: ConvEvent[] = [
      { id: "u1", session: "s1", ts: 1000, kind: "user_message", text: "Update API client" },
      {
        id: "tc1",
        session: "s1",
        ts: 1010,
        kind: "tool_call",
        call_id: "c1",
        name: "edit_file",
        input: {
          file_path: "src/api.ts",
          old_string: "const timeout = 5000;",
          new_string: "const timeout = 15000;\nconst retries = 2;",
        },
      },
      { id: "tr1", session: "s1", ts: 1020, kind: "tool_result", call_id: "c1", output: "ok", is_error: false },
      {
        id: "tc2",
        session: "s1",
        ts: 1030,
        kind: "tool_call",
        call_id: "c2",
        name: "write_file",
        input: { path: "src/api.test.ts", content: "test('ok', () => {});\n" },
      },
      { id: "tr2", session: "s1", ts: 1040, kind: "tool_result", call_id: "c2", output: "ok", is_error: false },
      { id: "a1", session: "s1", ts: 1050, kind: "assistant_message", text: "已更新超时设置并补充单测。" },

      { id: "u2", session: "s1", ts: 2000, kind: "user_message", text: "Summarize" },
      { id: "a2", session: "s1", ts: 2010, kind: "assistant_message", text: "没有新代码改动。" },
    ];

    const rows = foldEvents(events);
    const diffByAnchor = computeMobileTurnDiffByAnchorRow(rows);

    assert.equal(diffByAnchor.size, 1);
    const summary = diffByAnchor.get("a1");
    assert.ok(summary, "turn 1 diff should anchor onto final assistant row a1");
    assert.equal(summary.fileCount, 2);
    assert.equal(summary.added, 3);
    assert.equal(summary.deleted, 1);
    assert.equal(diffByAnchor.has("a2"), false);

    const badge = formatTurnDiffBadgeText(summary);
    assert.equal(badge, `+3 ${TURN_DIFF_MINUS_SIGN}1 · 2 文件`);
    assert.equal(EMOJI_RE.test(badge), false);
    assert.equal(mobileChangeKindLabel("added"), "新增");
    assert.equal(mobileChangeKindLabel("modified"), "修改");
    assert.equal(mobileChangeKindLabel("deleted"), "删除");
  });

  test("excludes failed edit calls from mobile turn diff summary", () => {
    const events: ConvEvent[] = [
      { id: "u1", session: "s2", ts: 1, kind: "user_message", text: "Try broken patch" },
      {
        id: "tc1",
        session: "s2",
        ts: 2,
        kind: "tool_call",
        call_id: "c1",
        name: "edit_file",
        input: { file_path: "src/broken.ts", old_string: "a", new_string: "b" },
      },
      { id: "tr1", session: "s2", ts: 3, kind: "tool_result", call_id: "c1", output: "target not found", is_error: true },
      { id: "a1", session: "s2", ts: 4, kind: "assistant_message", text: "匹配失败，未写入文件。" },
    ];
    const rows = foldEvents(events);
    const diffByAnchor = computeMobileTurnDiffByAnchorRow(rows);
    assert.equal(diffByAnchor.size, 0);
  });
});
