import { createServer } from "node:http";
import assert from "node:assert/strict";
import test from "node:test";
import { probeHostActionChainBackend } from "../src/actionChain/discovery.ts";
import { KeepAliveHttpDecisionBackend } from "../src/actionChain/decisionBackend.ts";

test("the live probe asks only for done, rejects empty JSON and passes visual frames as actual image parts", async t => {
  const requests: unknown[] = [];
  const service = createServer(async (req, res) => {
    let data = "";
    for await (const chunk of req) data += chunk;
    requests.push(JSON.parse(data).messages[0].content);
    const content = requests.length === 1 ? "{}" : JSON.stringify({ answers: { done: { noul: 1 } } });
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  await new Promise<void>(done => service.listen(0, "127.0.0.1", done));
  t.after(() => service.close());
  const address = service.address();
  assert.ok(address && typeof address === "object");
  const backend = { provider: "openai_json", baseUrl: "http://127.0.0.1:" + address.port, supportsImages: true, bypassProxy: true } as const;
  assert.equal((await probeHostActionChainBackend(backend, { env: {} })).ok, false);
  assert.equal((await probeHostActionChainBackend(backend, { env: {} })).ok, true);
  assert.deepEqual(Object.keys(JSON.parse(String(requests[0])).questions), ["done"]);
  const engine = new KeepAliveHttpDecisionBackend(backend, { env: {} });
  t.after(() => engine.close());
  const frame = Buffer.from("sample").toString("base64");
  await engine.decide({
    objective: "观察", doneCriteria: "完成", antiCriteria: "未完成", groundingMode: "ax",
    recentHistory: [], candidates: [], textSlots: {}, actions: [{ id: "noop", kind: "desktop_wait_stable", label: "等待" }],
    visualFrame: { base64: frame, mime: "image/png" },
  });
  const [text, image] = requests.at(-1) as { text: string; image_url: { url: string } }[];
  assert.ok(!text!.text.includes(frame));
  assert.equal(image!.image_url.url, "data:image/png;base64," + frame);
});
