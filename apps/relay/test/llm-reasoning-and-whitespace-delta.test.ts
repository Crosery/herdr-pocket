import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server, type ServerResponse } from "node:http";
import { makeLlm, type LlmTarget, type ToolDef } from "../src/assistant/llm.ts";

let server: Server;
let base: string;
let handler: (path: string, res: ServerResponse) => void = (_p, res) => res.writeHead(404).end();

before(async () => {
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => handler(req.url ?? "", res));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(async () => {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
});

function sse(res: ServerResponse, chunks: unknown[]) {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
  res.end("data: [DONE]\n\n");
}

function ndjson(res: ServerResponse, lines: unknown[]) {
  res.writeHead(200, { "content-type": "application/x-ndjson" });
  for (const l of lines) res.write(`${JSON.stringify(l)}\n`);
  res.end();
}

const TOOLS: ToolDef[] = [
  { name: "list_agents", description: "list agents", input_schema: { type: "object", properties: {} } },
];

describe("LLM streaming: all 5 protocols preserve reasoning and drop leading whitespace-only text deltas", () => {
  test("all 5 wire protocols accumulate reasoning into LlmResult.reasoning and gate leading whitespace deltas while preserving interior whitespace", async () => {
    handler = (path, res) => {
      if (path.startsWith("/an/")) {
        sse(res, [
          { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "step-a " } },
          { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "step-b" } },
          { type: "content_block_start", index: 1, content_block: { type: "text", text: "  \n" } },
          { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "\n\n" } },
          { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Hello" } },
          { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: " " } },
          { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "world" } },
          { type: "message_delta", delta: { stop_reason: "end_turn" } },
        ]);
        return;
      }
      if (path.startsWith("/oa/")) {
        sse(res, [
          { choices: [{ index: 0, delta: { reasoning_content: "oa-1 " } }] },
          { choices: [{ index: 0, delta: { reasoning: "oa-2" } }] },
          { choices: [{ index: 0, delta: { content: "\n  " } }] },
          { choices: [{ index: 0, delta: { content: "Hello" } }] },
          { choices: [{ index: 0, delta: { content: " " } }] },
          { choices: [{ index: 0, delta: { content: "world" } }] },
          { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
        ]);
        return;
      }
      if (path.startsWith("/resp/")) {
        sse(res, [
          { type: "response.reasoning_summary_text.delta", delta: "resp-1 " },
          { type: "response.reasoning_text.delta", delta: "resp-2" },
          { type: "response.output_text.delta", delta: "" },
          { type: "response.output_text.delta", delta: "\n\t " },
          { type: "response.output_text.delta", delta: "Hello" },
          { type: "response.output_text.delta", delta: " " },
          { type: "response.output_text.delta", delta: "world" },
          { type: "response.completed" },
        ]);
        return;
      }
      if (path.startsWith("/gem/")) {
        sse(res, [
          { candidates: [{ content: { parts: [{ thought: true, text: "gem-1 " }] } }] },
          { candidates: [{ content: { parts: [{ thought: true, text: "gem-2" }] } }] },
          { candidates: [{ content: { parts: [{ text: " \n " }] } }] },
          { candidates: [{ content: { parts: [{ text: "Hello" }] } }] },
          { candidates: [{ content: { parts: [{ text: " " }] } }] },
          { candidates: [{ content: { parts: [{ text: "world" }] }, finishReason: "STOP" }] },
        ]);
        return;
      }
      if (path.startsWith("/ol/")) {
        ndjson(res, [
          { message: { role: "assistant", thinking: "ol-1 " }, done: false },
          { message: { role: "assistant", thinking: "ol-2" }, done: false },
          { message: { role: "assistant", content: "\n " }, done: false },
          { message: { role: "assistant", content: "Hello" }, done: false },
          { message: { role: "assistant", content: " " }, done: false },
          { message: { role: "assistant", content: "world" }, done: true },
        ]);
        return;
      }
      res.writeHead(404).end();
    };

    const cases: Array<{ target: LlmTarget; expectedReasoning: string }> = [
      { target: { provider: "an", protocol: "anthropic", baseUrl: `${base}/an`, apiKey: "k", model: "m-an" }, expectedReasoning: "step-a step-b" },
      { target: { provider: "oa", protocol: "openai", baseUrl: `${base}/oa/v1`, apiKey: "k", model: "m-oa" }, expectedReasoning: "oa-1 oa-2" },
      { target: { provider: "resp", protocol: "openai-responses", baseUrl: `${base}/resp/v1`, apiKey: "k", model: "m-resp" }, expectedReasoning: "resp-1 resp-2" },
      { target: { provider: "gem", protocol: "gemini", baseUrl: `${base}/gem`, apiKey: "k", model: "m-gem" }, expectedReasoning: "gem-1 gem-2" },
      { target: { provider: "ol", protocol: "ollama", baseUrl: `${base}/ol`, model: "m-ol" }, expectedReasoning: "ol-1 ol-2" },
    ];

    for (const { target, expectedReasoning } of cases) {
      const textDeltas: string[] = [];
      const reasoningDeltas: string[] = [];
      const res = await makeLlm({ targets: [target] })({
        system: "sys",
        messages: [{ role: "user", content: "hi" }],
        tools: [],
        onText: (d) => textDeltas.push(d),
        onReasoning: (d) => {
          if (typeof d === "string") reasoningDeltas.push(d);
        },
      });
      assert.equal(res.reasoning, expectedReasoning, `${target.protocol} must preserve reasoning in LlmResult`);
      assert.equal(reasoningDeltas.join(""), expectedReasoning, `${target.protocol} must stream reasoning deltas`);
      assert.deepEqual(textDeltas, ["Hello", " ", "world"], `${target.protocol} must drop leading whitespace deltas without losing interior spaces`);
      assert.deepEqual(res.content, [{ type: "text", text: "Hello world" }], `${target.protocol} final text block must exclude leading whitespace noise`);
    }
  });

  test("whitespace-only text delta before tool_use never emits onText or creates empty text blocks", async () => {
    handler = (path, res) => {
      if (path.startsWith("/an-tool/")) {
        sse(res, [
          { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "plan tool" } },
          { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
          { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "\n\n  " } },
          { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "tu_1", name: "list_agents" } },
          { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: "{}" } },
          { type: "message_delta", delta: { stop_reason: "tool_use" } },
        ]);
        return;
      }
      if (path.startsWith("/gem-tool/")) {
        sse(res, [
          { candidates: [{ content: { parts: [{ thought: true, text: "plan gem tool" }] } }] },
          { candidates: [{ content: { parts: [{ text: "\n" }] } }] },
          { candidates: [{ content: { parts: [{ functionCall: { name: "list_agents", args: {} } }] }, finishReason: "STOP" }] },
        ]);
        return;
      }
      res.writeHead(404).end();
    };

    for (const [target, expectedReasoning] of [
      [{ provider: "an", protocol: "anthropic", baseUrl: `${base}/an-tool`, apiKey: "k", model: "m-an" } as LlmTarget, "plan tool"],
      [{ provider: "gem", protocol: "gemini", baseUrl: `${base}/gem-tool`, apiKey: "k", model: "m-gem" } as LlmTarget, "plan gem tool"],
    ] as const) {
      const textDeltas: string[] = [];
      const res = await makeLlm({ targets: [target] })({
        system: "sys",
        messages: [{ role: "user", content: "check" }],
        tools: TOOLS,
        onText: (d) => textDeltas.push(d),
      });
      assert.deepEqual(textDeltas, [], `${target.protocol} must NOT emit onText for whitespace-only delta before tool_use`);
      assert.equal(res.reasoning, expectedReasoning);
      assert.equal(res.content.length, 1);
      assert.equal(res.content[0]?.type, "tool_use");
    }
  });
});
