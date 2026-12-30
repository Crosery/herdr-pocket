import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ConvEvent } from "@herdr-pocket/protocol";
import { foldConvEvents } from "../src/lib/chatFold.ts";
import { copyToClipboard } from "../src/lib/bridge.ts";

function ev(id: string, kind: "user_message" | "assistant_message", text: string, extra?: Partial<ConvEvent>): ConvEvent {
  return { id, session: "demo-sess", ts: Date.UTC(2032, 1, 1), kind, text, ...extra } as ConvEvent;
}

describe("Q10 & Q23 Desktop copy honesty and verbatim user text reuse", () => {
  test("Q23: foldConvEvents preserves verbatim copyText for attachment-free user messages including code, links, paths, and indentation", () => {
    const samples = [
      '请复查以下部分：\n```python\ndef render():\n    return "[Image #1]"\n```',
      "请复查以下部分：\n请点 [Image #1](https://pocket.example.com/help) 查看说明",
      "请复查以下部分：\n项目文档接口路径如下：\n/api/report/status",
      "请核对这个文件路径：\n/tmp/demo/report.json",
      "    const keepIndent = true;\n        return keepIndent;",
    ];
    for (let i = 0; i < samples.length; i++) {
      const sample = samples[i]!;
      const rows = foldConvEvents([ev(`u-${i}`, "user_message", sample)], "standard");
      const userRow = rows.find((r) => r.kind === "user");
      assert.ok(userRow && userRow.kind === "user");
      assert.equal(userRow.copyText, sample, `sample ${i} copyText must stay verbatim`);
    }
  });

  test("Q23: foldConvEvents strips ONLY authoritative attachments in copyText while preserving user text & code", () => {
    const raw = "请复查接口：\n/api/report/status\n/tmp/herdr-pocket-put-1/shot.png";
    const rows = foldConvEvents(
      [ev("u-auth", "user_message", raw, { attachments: ["/tmp/herdr-pocket-put-1/shot.png"] })],
      "standard",
    );
    const userRow = rows.find((r) => r.kind === "user");
    assert.ok(userRow && userRow.kind === "user");
    assert.equal(userRow.copyText, "请复查接口：\n/api/report/status");
  });

  test("Q10: copyToClipboard returns false when both Clipboard API and execCommand deny writes", async () => {
    const prevNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    const prevDoc = Object.getOwnPropertyDescriptor(globalThis, "document");
    try {
      Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: {
          clipboard: {
            writeText: async () => {
              throw new Error("denied");
            },
          },
        },
      });
      Object.defineProperty(globalThis, "document", {
        configurable: true,
        value: {
          addEventListener() {},
          removeEventListener() {},
          execCommand: () => false,
        },
      });
      const ok = await copyToClipboard("仅供演示，请概括标题。");
      assert.equal(ok, false);
    } finally {
      if (prevNav) Object.defineProperty(globalThis, "navigator", prevNav);
      else delete (globalThis as Record<string, unknown>).navigator;
      if (prevDoc) Object.defineProperty(globalThis, "document", prevDoc);
      else delete (globalThis as Record<string, unknown>).document;
    }
  });
});
