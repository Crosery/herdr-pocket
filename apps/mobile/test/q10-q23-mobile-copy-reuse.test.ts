import assert from "node:assert/strict";
import test from "node:test";
import type { ConvEvent } from "@herdr-pocket/protocol";

const moduleName = "node:module";
const { registerHooks } = await import(moduleName);
const protocolUrl = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;
type ResolveCtx = { parentURL?: string };
const hooks = registerHooks({
  resolve(id: string, ctx: ResolveCtx, next: (spec: string, c: ResolveCtx) => { url: string }) {
    if (id === "@herdr-pocket/protocol") return next(protocolUrl, ctx);
    if ((id.startsWith("./") || id.startsWith("../")) && ctx.parentURL?.includes("/apps/mobile/src/") && !/\.[a-z]+$/i.test(id)) {
      return next(`${id}.ts`, ctx);
    }
    return next(id, ctx);
  },
});
const { resolveUserMessageCopyText } = await import("@herdr-pocket/protocol");
const { foldEvents } = await import("../src/lib/chatFold.ts");
hooks.deregister();

test("Q23 mobile: foldEvents preserves attachment-free user text verbatim and passes authoritative attachments through", () => {
  const samples = [
    '请复查以下部分：\n```python\ndef render():\n    return "[Image #1]"\n```',
    "请复查以下部分：\n请点 [Image #1](https://pocket.example.com/help) 查看说明",
    "请复查以下部分：\n项目文档接口路径如下：\n/api/report/status",
    "请核对这个文件路径：\n/tmp/demo/report.json",
    "    const keepIndent = 1;",
  ];
  for (let i = 0; i < samples.length; i++) {
    const sample = samples[i]!;
    const rows = foldEvents(
      [{ id: `m-${i}`, session: "s1", ts: Date.UTC(2032, 1, 1), kind: "user_message", text: sample } as ConvEvent],
      "standard",
    );
    const userRow = rows.find((r) => r.type === "user");
    assert.ok(userRow && userRow.type === "user");
    assert.equal(userRow.attachments, undefined);
    assert.equal(resolveUserMessageCopyText(userRow.text, userRow.attachments), sample);
  }

  const withAuth = foldEvents(
    [
      {
        id: "m-auth",
        session: "s1",
        ts: Date.UTC(2032, 1, 1),
        kind: "user_message",
        text: "请核对接口：\n/api/report/status\n/tmp/herdr-pocket-put-2/pic.png",
        attachments: ["/tmp/herdr-pocket-put-2/pic.png"],
      } as ConvEvent,
    ],
    "standard",
  );
  const authRow = withAuth.find((r) => r.type === "user");
  assert.ok(authRow && authRow.type === "user");
  assert.deepEqual(authRow.attachments, ["/tmp/herdr-pocket-put-2/pic.png"]);
  assert.equal(resolveUserMessageCopyText(authRow.text, authRow.attachments), "请核对接口：\n/api/report/status");
});
