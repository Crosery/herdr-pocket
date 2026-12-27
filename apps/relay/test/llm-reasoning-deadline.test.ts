import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_FIRST_BYTE_TIMEOUT_MS, DEFAULT_TOTAL_TIMEOUT_MS, MULTIMODAL_FIRST_BYTE_TIMEOUT_MS,
  makeLlm, resolveEffectiveFirstByteMs, resolveEffectiveTotalMs,
  type LlmRequest, type LlmTarget,
} from "../src/assistant/llm.ts";
import { ASSISTANT_PRACTICAL_INPUT_TOKEN_BUDGET } from "../src/assistant/contextHandoff.ts";

const target: LlmTarget = { provider: "local", model: "reasoning", protocol: "openai",
  baseUrl: "https://pocket.example.com/v1", reasoningEffort: "xhigh" };
const request: LlmRequest = { system: "阅读现状", tools: [],
  messages: [{ role: "user", content: "项".repeat(ASSISTANT_PRACTICAL_INPUT_TOKEN_BUDGET / 2) }] };
const heavy = { targets: [target] };

test("first-token patience follows the actual wire effort per attempt, never the primary label", () => {
  const original = DEFAULT_FIRST_BYTE_TIMEOUT_MS;
  assert.equal(resolveEffectiveFirstByteMs({ targets: [] }, request), original);
  const high = resolveEffectiveFirstByteMs(heavy, request);
  assert.ok(high > original && high < DEFAULT_TOTAL_TIMEOUT_MS);
  assert.equal(resolveEffectiveTotalMs(heavy, request), DEFAULT_TOTAL_TIMEOUT_MS);
  for (const effort of ["high", "xhigh", "max", "ultra"]) {
    assert.equal(resolveEffectiveFirstByteMs({ targets: [{ ...target, reasoningEffort: effort }] }, request), high);
  }
  for (const effort of ["auto", "low", "unknown", "medium"]) {
    assert.equal(resolveEffectiveFirstByteMs({ targets: [{ ...target, reasoningEffort: effort }] }, request), original);
  }
  assert.equal(resolveEffectiveFirstByteMs(heavy, { ...request, adaptiveLightweightEffort: true }), original);
  assert.equal(resolveEffectiveFirstByteMs(heavy, { ...request, reasoningEffortOverride: "low" }), original);
  for (const firstByteMs of [original / 2, original, high * 2]) {
    assert.equal(resolveEffectiveFirstByteMs({ ...heavy, firstByteMs }, request), firstByteMs);
  }
  const vision: LlmRequest = { ...request, messages: [{ role: "user", content: [{ type: "image", mimeType: "image/png", data: "" }] }] };
  assert.ok(resolveEffectiveFirstByteMs({ ...heavy, firstByteMs: original }, vision) >= MULTIMODAL_FIRST_BYTE_TIMEOUT_MS);
});

test("slow reasoning survives the ordinary deadline; fallback resets preview and gets its own short budget", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const requests: { signal: AbortSignal; stream: ReadableStreamDefaultController<Uint8Array> }[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, options: RequestInit) => {
    return new Response(new ReadableStream<Uint8Array>({ start(stream) {
      const signal = options.signal!;
      signal.addEventListener("abort", () => stream.error(new Error("timed out")), { once: true });
      requests.push({ signal, stream });
    } }), { headers: { "content-type": "text/event-stream" } });
  });
  const second = { ...target, provider: "backup", model: "light", reasoningEffort: "low" };
  const llm = makeLlm({ targets: [target, second] });
  const shown: string[] = [];
  let text = "";
  const input = { ...request, onAttemptStart: () => { text = ""; }, onText: (delta: string) => { shown.push(text += delta); } };
  const next = () => new Promise<void>(done => setImmediate(done));
  const event = (data: unknown) => new TextEncoder().encode("data: " + JSON.stringify(data) + "\n\n");
  const pending = llm(input);
  await next();
  t.mock.timers.tick(DEFAULT_FIRST_BYTE_TIMEOUT_MS);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.signal.aborted, false);
  requests[0]!.stream.enqueue(event({ choices: [{ delta: { content: "未完成" } }] }));
  requests[0]!.stream.enqueue(event({ error: { message: "interrupted" } }));
  await next();
  assert.equal(requests.length, 2);
  requests[1]!.stream.enqueue(event({ choices: [{ delta: { content: "新答复" }, finish_reason: "stop" }] }));
  requests[1]!.stream.close();
  assert.equal((await pending).model, second.model);
  assert.deepEqual(shown, ["未完成", "新答复"]);
  const failed = assert.rejects(llm(input), /no answer in time/);
  await next();
  t.mock.timers.tick(resolveEffectiveFirstByteMs(heavy, input));
  await next();
  assert.equal(requests.at(-1)!.signal.aborted, false);
  assert.equal(requests.length, 4);
  t.mock.timers.tick(DEFAULT_FIRST_BYTE_TIMEOUT_MS);
  await failed;
  assert.equal(requests.at(-1)!.signal.aborted, true);
});

test("a room must not upgrade an unmarked EOF into a completed message in any streaming protocol", async t => {
  const chunks = {
    "openai": { choices: [{ delta: { content: "partial" } }] },
    "openai-responses": { type: "response.output_text.delta", delta: "partial" },
    "ollama": { message: { content: "partial" } },
    "anthropic": { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "partial" } },
    "gemini": { candidates: [{ content: { parts: [{ text: "partial" }] } }] },
  } as const;
  let wire = "";
  t.mock.method(globalThis, "fetch", async () => new Response(wire));
  for (const protocol of Object.keys(chunks) as (keyof typeof chunks)[]) {
    const client = makeLlm({ targets: [{ ...target, protocol }] });
    const start = protocol === "anthropic"
      ? 'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n' : "";
    wire = start + (protocol === "ollama" ? "" : "data: ") + JSON.stringify(chunks[protocol]) + "\n\n";
    const input = { ...request, requireFinalEvent: true };
    const response = await client(input);
    assert.equal(response.content[0]?.type, "text", protocol);
    assert.equal(response.stopReason, null, protocol);
  }
});
