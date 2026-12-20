import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RpcMethod, RpcParams, RpcResult, ServerFrame } from "@herdr-pocket/protocol";
import { Assistant } from "../src/assistant/assistant.ts";
import { Sealer } from "../src/assistant/configstore.ts";
import { makeLlm, type LlmTarget, type ToolDef } from "../src/assistant/llm.ts";
import { Store } from "../src/store.ts";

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

describe("LLM streaming: all 5 protocols preserve reasoning, trim empty reasoning, and drop leading whitespace-only text deltas", () => {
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

  test("whitespace-only reasoning never leaks into LlmResult.reasoning across all 5 protocols", async () => {
    handler = (path, res) => {
      if (path.startsWith("/ws-an/")) {
        sse(res, [
          { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "  \n" } },
          { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "\t  " } },
          { type: "content_block_start", index: 1, content_block: { type: "text", text: "ok" } },
          { type: "message_delta", delta: { stop_reason: "end_turn" } },
        ]);
        return;
      }
      if (path.startsWith("/ws-oa/")) {
        sse(res, [
          { choices: [{ index: 0, delta: { reasoning_content: " \n " } }] },
          { choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] },
        ]);
        return;
      }
      if (path.startsWith("/ws-resp/")) {
        sse(res, [
          { type: "response.reasoning_text.delta", delta: "\n  " },
          { type: "response.output_text.delta", delta: "ok" },
          { type: "response.completed" },
        ]);
        return;
      }
      if (path.startsWith("/ws-gem/")) {
        sse(res, [
          { candidates: [{ content: { parts: [{ thought: true, text: " \n" }] } }] },
          { candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }] },
        ]);
        return;
      }
      if (path.startsWith("/ws-ol/")) {
        ndjson(res, [
          { message: { role: "assistant", thinking: "   \n" }, done: false },
          { message: { role: "assistant", content: "ok" }, done: true },
        ]);
        return;
      }
      res.writeHead(404).end();
    };

    const targets: LlmTarget[] = [
      { provider: "an", protocol: "anthropic", baseUrl: `${base}/ws-an`, apiKey: "k", model: "m-an" },
      { provider: "oa", protocol: "openai", baseUrl: `${base}/ws-oa/v1`, apiKey: "k", model: "m-oa" },
      { provider: "resp", protocol: "openai-responses", baseUrl: `${base}/ws-resp/v1`, apiKey: "k", model: "m-resp" },
      { provider: "gem", protocol: "gemini", baseUrl: `${base}/ws-gem`, apiKey: "k", model: "m-gem" },
      { provider: "ol", protocol: "ollama", baseUrl: `${base}/ws-ol`, model: "m-ol" },
    ];
    for (const target of targets) {
      const res = await makeLlm({ targets: [target] })({
        system: "sys",
        messages: [{ role: "user", content: "hi" }],
        tools: [],
      });
      assert.equal(res.reasoning, undefined, `${target.protocol} must not return whitespace-only reasoning`);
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

  test("Assistant streaming layer ignores whitespace reasoning/text deltas and updates live thinking detail to latest heading instead of freezing on first 96 chars", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-asst-ws-detail-"));
    const store = new Store(join(dir, "relay.db"));
    const sealer = new Sealer(null);
    const workspace = store.workspace(sealer);
    let asst: Assistant | undefined;

    try {
      const frames: ServerFrame[] = [];
      let clock = 1_760_000_000_000;
      asst = new Assistant({
        store,
        workspace,
        promptEpoch: 0,
        now: () => (clock += 100),
        host: {
          devices: () => [],
          agents: () => [],
          call: async <M extends RpcMethod>(_d: string, _m: M, _p: RpcParams<M>) => ({ ok: true } as unknown as RpcResult<M>),
          toViewers: (frame) => frames.push(structuredClone(frame)),
          log: () => {},
        },
        llm: async (req) => {
          // 1. Whitespace-only reasoning before real content must NOT emit thinkingStreaming=true
          req.onReasoning?.("   \n\t  ");
          // 2. Real multi-heading reasoning exceeding 96 chars + <signature> + **** concatenation
          req.onReasoning?.("<signature>opaque-sig</signature>**Initial Phase**\n" + "A".repeat(120) + "\n**Second Phase****Latest Active Heading**");
          // 3. Leading whitespace-only text delta must NOT close thinking or create an empty bubble
          req.onText?.("\n\n   ");
          // 4. Real answer
          req.onText?.("已完成检查。");
          return {
            content: [{ type: "text", text: "已完成检查。" }],
            stopReason: "end_turn",
            model: "test-reasoning-model",
          };
        },
      });

      asst.say("检查一下状态", { id: "v1", name: "Desktop" });
      await (asst as unknown as { chain: Promise<unknown> }).chain;

      const assistantItems = frames
        .filter((f): f is Extract<ServerFrame, { type: "assistant_item" }> => f.type === "assistant_item")
        .map((f) => f.item)
        .filter((it) => it.role === "assistant");

      // No draft should ever have whitespace-only text
      for (const it of assistantItems) {
        if (it.text.length > 0) {
          assert.ok(it.text.trim().length > 0, `Draft must never emit whitespace-only text bubble: ${JSON.stringify(it.text)}`);
        }
      }

      // Live running thinking draft must track the LATEST heading rather than freezing on first 96 chars
      const runningThinkingDraft = assistantItems.find((it) =>
        it.traceSteps?.some((s) => s.kind === "thinking" && s.status === "running"),
      );
      assert.ok(runningThinkingDraft, "Expected live running thinking draft");
      const runningStep = runningThinkingDraft.traceSteps!.find((s) => s.kind === "thinking" && s.status === "running")!;
      assert.equal(runningStep.detail, "Latest Active Heading", "Live thinking detail must track latest heading and strip <signature>/****");
      assert.ok(!runningStep.detail?.includes("<signature>"));

      // Finalized step keeps clean first heading
      const finalItem = assistantItems.at(-1)!;
      const finalThink = finalItem.traceSteps?.find((s) => s.kind === "thinking");
      assert.equal(finalThink?.status, "done");
      assert.equal(finalThink?.detail, "Initial Phase");
    } finally {
      asst?.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
