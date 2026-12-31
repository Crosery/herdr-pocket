import assert from "node:assert/strict";
import test, { describe } from "node:test";
import {
  computeLineDiffStats,
  computeTurnDiffSummaryFromTools,
  extractTurnDiffMapFromEvents,
  formatTurnDiffBadgeText,
  TURN_DIFF_EXACT_LCS_LINE_LIMIT,
  TURN_DIFF_MINUS_SIGN,
  type ConvEvent,
} from "../src/index.ts";

const EMOJI_RE = /\p{Extended_Pictographic}/u;

describe("packages/protocol turnDiffStats (zero-RPC single-turn diff summary)", () => {
  test("computes accurate line-level LCS additions and deletions without counting unchanged context", () => {
    const oldText = ["const a = 1;", "const b = 2;", "const c = 3;", "const d = 4;"].join("\n");
    const newText = ["const a = 1;", "const b = 20;", "const x = 99;", "const c = 3;", "const d = 4;"].join("\n");
    const res = computeLineDiffStats(oldText, newText);
    assert.equal(res.added, 2);
    assert.equal(res.deleted, 1);
    assert.ok(res.ops.some((op) => op.kind === "del" && op.text === "const b = 2;"));
    assert.ok(res.ops.some((op) => op.kind === "add" && op.text === "const b = 20;"));
    assert.ok(res.ops.some((op) => op.kind === "add" && op.text === "const x = 99;"));
  });

  test("handles huge blocks above LCS cap via linear fallback without hanging", () => {
    const count = TURN_DIFF_EXACT_LCS_LINE_LIMIT + 120;
    const oldLines = Array.from({ length: count }, (_, i) => `line-${i}`);
    const newLines = [...oldLines];
    newLines[10] = "changed-10";
    newLines.push("extra-a", "extra-b");
    const res = computeLineDiffStats(oldLines.join("\n"), newLines.join("\n"));
    assert.equal(res.deleted, 1);
    assert.equal(res.added, 3);
  });

  test("parses edit, write_file, multiedit, replace_file_content, apply_patch, unified diff, and delete_file", () => {
    const summary = computeTurnDiffSummaryFromTools("turn-1", [
      {
        name: "write_file",
        input: { path: "./src/newUtil.ts", content: "export const ok = true;\nexport const n = 1;\n" },
      },
      {
        name: "default_api:edit_file",
        input: {
          file_path: "src/newUtil.ts",
          old_string: "export const n = 1;",
          new_string: "export const n = 2;\nexport const m = 3;",
        },
      },
      {
        name: "apply_patch",
        input: {
          patch: [
            "*** Begin Patch",
            "*** Update File: src/app.ts",
            "@@ -1,2 +1,3 @@",
            " const x = 1;",
            "-const y = 2;",
            "+const y = 20;",
            "+const z = 30;",
            "*** Delete File: src/legacy.ts",
            "-export const old = 1;",
            "*** End Patch",
          ].join("\n"),
        },
      },
      {
        name: "multi_replace_file_content",
        input: {
          TargetFile: "src/helper.ts",
          ReplacementChunks: [
            { TargetContent: "foo()", ReplacementContent: "bar()" },
            { TargetContent: "a = 1", ReplacementContent: "a = 2\nb = 3" },
          ],
        },
      },
      {
        name: "edit_file",
        input: { file_path: "src/failed.ts", old_string: "bad", new_string: "good" },
        isError: true,
      },
    ]);

    assert.equal(summary.hasChanges, true);
    assert.equal(summary.fileCount, 4);
    // newUtil: +2 from write, then +2 -1 from edit (kind remains "added")
    const newUtil = summary.files.find((f) => f.path === "src/newUtil.ts");
    assert.ok(newUtil);
    assert.equal(newUtil.kind, "added");
    assert.equal(newUtil.added, 4);
    assert.equal(newUtil.deleted, 1);

    // app.ts: +2 -1 from apply_patch
    const app = summary.files.find((f) => f.path === "src/app.ts");
    assert.ok(app);
    assert.equal(app.kind, "modified");
    assert.equal(app.added, 2);
    assert.equal(app.deleted, 1);

    // legacy.ts: -1 deleted
    const legacy = summary.files.find((f) => f.path === "src/legacy.ts");
    assert.ok(legacy);
    assert.equal(legacy.kind, "deleted");
    assert.equal(legacy.added, 0);
    assert.equal(legacy.deleted, 1);

    // helper.ts: +3 -2
    const helper = summary.files.find((f) => f.path === "src/helper.ts");
    assert.ok(helper);
    assert.equal(helper.added, 3);
    assert.equal(helper.deleted, 2);

    // Errored edit is excluded by default
    assert.equal(summary.files.find((f) => f.path === "src/failed.ts"), undefined);

    assert.equal(summary.added, 9);
    assert.equal(summary.deleted, 5);

    const badge = formatTurnDiffBadgeText(summary);
    assert.equal(badge, `+9 ${TURN_DIFF_MINUS_SIGN}5 · 4 文件`);
    assert.equal(EMOJI_RE.test(badge), false);
  });

  test("extractTurnDiffMapFromEvents partitions multi-turn ConvEvent streams with zero cross-turn leakage", () => {
    const events: ConvEvent[] = [
      { id: "u1", session: "s1", ts: 1, kind: "user_message", text: "turn 1" },
      { id: "tc1", session: "s1", ts: 2, kind: "tool_call", call_id: "c1", name: "read_file", input: { path: "a.ts" } },
      { id: "tr1", session: "s1", ts: 3, kind: "tool_result", call_id: "c1", output: "ok", is_error: false },
      { id: "a1", session: "s1", ts: 4, kind: "assistant_message", text: "only read" },

      { id: "u2", session: "s1", ts: 5, kind: "user_message", text: "turn 2" },
      {
        id: "tc2",
        session: "s1",
        ts: 6,
        kind: "tool_call",
        call_id: "c2",
        name: "edit",
        input: { file_path: "src/core.ts", old_string: "v = 1", new_string: "v = 2\nw = 3" },
      },
      { id: "tr2", session: "s1", ts: 7, kind: "tool_result", call_id: "c2", output: "ok", is_error: false },
      {
        id: "tc3",
        session: "s1",
        ts: 8,
        kind: "tool_call",
        call_id: "c3",
        name: "edit",
        input: { file_path: "src/nope.ts", old_string: "a", new_string: "b" },
      },
      { id: "tr3", session: "s1", ts: 9, kind: "tool_result", call_id: "c3", output: "failed", is_error: true },
      { id: "a2", session: "s1", ts: 10, kind: "assistant_message", text: "done" },
    ];

    const map = extractTurnDiffMapFromEvents(events);
    assert.equal(map.has("u1"), false, "read-only turn produces no diff badge");
    const t2 = map.get("u2");
    assert.ok(t2);
    assert.equal(t2.fileCount, 1);
    assert.equal(t2.added, 2);
    assert.equal(t2.deleted, 1);
    assert.equal(t2.files[0]?.path, "src/core.ts");
  });

  test("caps snippet lines per file and reports truncatedLines cleanly", () => {
    const body = Array.from({ length: 120 }, (_, i) => `export const line${i} = ${i};`).join("\n");
    const summary = computeTurnDiffSummaryFromTools(
      "turn-big",
      [{ name: "write_file", input: { path: "src/big.ts", content: body } }],
      { maxSnippetLinesPerFile: 12 },
    );
    assert.equal(summary.added, 120);
    assert.equal(summary.files[0]?.hunks.length, 12);
    assert.equal(summary.files[0]?.truncatedLines, 108);
  });
});
