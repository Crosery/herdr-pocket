import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { AcpAssistantRunner, type AcpToolStep } from "../src/acpAssistantRunner.ts";
import {
  extractAcpToolStepMeta,
  mergeAcpToolStep,
  redactAcpToolSecrets,
} from "../src/acpToolStepMeta.ts";

const MOCK_ACP_TOOL_TRANSPARENCY_PEER = String.raw`
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");

rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  const { id, method, params } = req;
  if (method === "initialize") {
    return send({ jsonrpc: "2.0", id, result: { protocolVersion: 1, agentCapabilities: {} } });
  }
  if (method === "session/new") {
    return send({ jsonrpc: "2.0", id, result: { sessionId: "sess-transparency-1" } });
  }
  if (method === "session/prompt") {
    const sid = params.sessionId;
    const emit = (update) =>
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update } });

    // 1. read tool_call -> status-only tool_call_update (no title/kind/rawInput)
    emit({
      sessionUpdate: "tool_call",
      toolCallId: "tc_read",
      title: "read",
      kind: "read",
      rawInput: { path: "src/foo.ts", line: 42 },
      status: "in_progress",
    });
    emit({
      sessionUpdate: "tool_call_update",
      toolCallId: "tc_read",
      status: "completed",
    });

    // 2. bash tool_call with secrets -> status-only tool_call_update
    emit({
      sessionUpdate: "tool_call",
      toolCallId: "tc_bash",
      name: "bash",
      kind: "execute",
      rawInput: {
        command: "curl -H 'Authorization: Bearer topsecret_token_999' https://api.example.com/v1?api_key=AIzaSyExampleKey1234567890",
      },
      status: "in_progress",
    });
    emit({
      sessionUpdate: "tool_call_update",
      toolCallId: "tc_bash",
      status: "completed",
    });

    // 3. web_search with late-arriving rawInput on tool_call_update
    emit({
      sessionUpdate: "tool_call",
      toolCallId: "tc_search",
      title: "web_search",
      kind: "search",
      status: "pending",
    });
    emit({
      sessionUpdate: "tool_call_update",
      toolCallId: "tc_search",
      rawInput: { query: "蓝色星原 日常攻略" },
      status: "in_progress",
    });
    emit({
      sessionUpdate: "tool_call_update",
      toolCallId: "tc_search",
      status: "completed",
    });

    // 4. browser_act batch tool_call -> status-only failed update
    emit({
      sessionUpdate: "tool_call",
      toolCallId: "tc_browser",
      toolName: "browser_act",
      kind: "browser",
      rawInput: {
        op: "batch",
        actions: [
          { op: "click", target: "@e1" },
          { op: "fill", target: "@e2", value: "demo" },
          { op: "press", key: "Enter" },
        ],
        screenshotAfter: true,
      },
      status: "in_progress",
    });
    emit({
      sessionUpdate: "tool_call_update",
      toolCallId: "tc_browser",
      status: "failed",
    });

    emit({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "全部核查完成" },
    });
    return send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
  }
  send({ jsonrpc: "2.0", id, result: {} });
});
`;

describe("ACP tool-step metadata transparency, per-turn merge, and secret redaction", () => {
  test("extractAcpToolStepMeta extracts toolName, title, kind, and concise detail from rawInput, locations, and content", () => {
    const readStep = extractAcpToolStepMeta({
      toolCallId: "c1",
      title: "read",
      kind: "read",
      rawInput: { file_path: "packages/protocol/src/index.ts" },
      status: "in_progress",
    });
    assert.equal(readStep.toolCallId, "c1");
    assert.equal(readStep.title, "read");
    assert.equal(readStep.toolName, "read");
    assert.equal(readStep.kind, "read");
    assert.equal(readStep.detail, "packages/protocol/src/index.ts");

    const locStep = extractAcpToolStepMeta({
      toolCallId: "c2",
      _meta: { toolName: "read_file" },
      kind: "read",
      locations: [{ path: "apps/hostd/src/host.ts", line: 8290 }],
      status: "in_progress",
    });
    assert.equal(locStep.toolName, "read_file");
    assert.equal(locStep.title, "read_file");
    assert.equal(locStep.detail, "apps/hostd/src/host.ts:8290");

    const diffContentStep = extractAcpToolStepMeta({
      toolCallId: "c3",
      name: "edit",
      kind: "edit",
      content: [{ type: "diff", path: "apps/relay/src/assistant/acpLlmBridge.ts" }],
      status: "in_progress",
    });
    assert.equal(diffContentStep.toolName, "edit");
    assert.equal(diffContentStep.detail, "apps/relay/src/assistant/acpLlmBridge.ts");

    const browserBatchStep = extractAcpToolStepMeta({
      toolCallId: "c4",
      name: "browser_act",
      rawInput: {
        op: "batch",
        actions: [{ op: "open", url: "https://example.com" }, { op: "click", target: "@e3" }],
      },
      status: "in_progress",
    });
    assert.equal(browserBatchStep.detail, "batch (2步: open→click)");
  });

  test("redactAcpToolSecrets scrubs Bearer, sk-, AIza, ghp_, JWT, URL credentials, and secret key-value fields", () => {
    const fakeSkProj = ["sk", "proj", "abc1234567890xyz999"].join("-");
    const fakeAiza = ["AIza", "SyDemoSecretKey123456789012345"].join("");
    const fakeGhp = ["ghp", "1234567890abcdef1234567890"].join("_");
    const secretSamples = [
      "Bearer abcdef1234567890_secret",
      fakeSkProj,
      fakeAiza,
      fakeGhp,
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyMTIzIn0.sig123456",
      "superSecretPass99",
      "my_private_token_value",
    ];
    const combined = [
      `curl -H "Authorization: ${secretSamples[0]}"`,
      `OPENAI_API_KEY=${secretSamples[1]}`,
      `https://alice:${secretSamples[5]}@api.example.com/data?key=${secretSamples[2]}&token=${secretSamples[3]}`,
      `jwt=${secretSamples[4]}`,
      `secret=${secretSamples[6]}`,
    ].join(" ");

    const redacted = redactAcpToolSecrets(combined);
    for (const secret of secretSamples) {
      assert.ok(!redacted.includes(secret), `Secret must be redacted from output: ${secret} in ${redacted}`);
    }
    assert.ok(redacted.includes("[REDACTED]"), "Redacted output must contain [REDACTED] markers");

    // Object-level secret keys in rawInput must never be picked up by generic fallback
    const secretObjStep = extractAcpToolStepMeta({
      toolCallId: "c_sec",
      title: "api_call",
      rawInput: {
        api_key: ["sk", "live", "neverleakthisvalue12345"].join("-"),
        password: "ultra_secret_password",
        token: ["ghp", "neverleakthispat123456789"].join("_"),
        endpoint: "https://pocket.example.com/status",
      },
    });
    assert.equal(secretObjStep.detail, "endpoint=https://pocket.example.com/status");
    assert.ok(!secretObjStep.detail?.includes("neverleak"));
    assert.ok(!secretObjStep.detail?.includes("ultra_secret"));
  });

  test("mergeAcpToolStep preserves title, kind, toolName, and detail across status-only updates", () => {
    const initial = extractAcpToolStepMeta({
      toolCallId: "tc_merge",
      title: "bash",
      kind: "execute",
      rawInput: { command: "git status" },
      status: "in_progress",
    });
    const statusOnly = extractAcpToolStepMeta({
      toolCallId: "tc_merge",
      status: "completed",
    });
    const merged = mergeAcpToolStep(initial, statusOnly);
    assert.equal(merged.toolCallId, "tc_merge");
    assert.equal(merged.title, "bash");
    assert.equal(merged.toolName, "bash");
    assert.equal(merged.kind, "execute");
    assert.equal(merged.detail, "git status");
    assert.equal(merged.status, "completed");
  });

  test("AcpAssistantRunner preserves real tool metadata through status-only tool_call_update and redacts secrets end-to-end", async () => {
    const runner = new AcpAssistantRunner({
      harnesses: [
        {
          id: "mock-omp",
          label: "Mock OMP",
          command: process.execPath,
          args: ["-e", MOCK_ACP_TOOL_TRANSPARENCY_PEER],
        },
      ],
    });
    const streamedSteps: AcpToolStep[] = [];
    try {
      const res = await runner.runPromptWithFallback({
        harness: "mock-omp",
        sessionKey: "transparency-test",
        prompt: "inspect workspace",
        onToolStep: (step) => streamedSteps.push({ ...step }),
      });
      assert.equal(res.ok, true);
      if (!res.ok) return;

      // Verify completed read step still carries title, kind, toolName, and detail
      const readDone = streamedSteps.find((s) => s.toolCallId === "tc_read" && s.status === "completed");
      assert.ok(readDone, "Expected completed tc_read step");
      assert.equal(readDone.title, "read");
      assert.equal(readDone.toolName, "read");
      assert.equal(readDone.kind, "read");
      assert.equal(readDone.detail, "src/foo.ts:42");

      // Verify bash step preserves metadata on completed AND redacts Bearer + AIza secrets
      const bashDone = streamedSteps.find((s) => s.toolCallId === "tc_bash" && s.status === "completed");
      assert.ok(bashDone, "Expected completed tc_bash step");
      assert.equal(bashDone.title, "bash");
      assert.equal(bashDone.toolName, "bash");
      assert.equal(bashDone.kind, "execute");
      assert.ok(bashDone.detail?.includes("curl"), `Expected curl in detail, got: ${bashDone.detail}`);
      assert.ok(!bashDone.detail?.includes("topsecret_token_999"), "Bearer secret must not leak");
      assert.ok(!bashDone.detail?.includes("AIzaSyExampleKey1234567890"), "API key must not leak");
      assert.ok(bashDone.detail?.includes("[REDACTED]"), "Redacted marker expected in bash detail");

      // Verify web_search picks up late-arriving rawInput query and retains it at completed
      const searchDone = streamedSteps.find((s) => s.toolCallId === "tc_search" && s.status === "completed");
      assert.ok(searchDone, "Expected completed tc_search step");
      assert.equal(searchDone.title, "web_search");
      assert.equal(searchDone.kind, "search");
      assert.equal(searchDone.detail, "蓝色星原 日常攻略");

      // Verify browser_act batch summarizes sub-actions and preserves metadata on failed update
      const browserFailed = streamedSteps.find((s) => s.toolCallId === "tc_browser" && s.status === "failed");
      assert.ok(browserFailed, "Expected failed tc_browser step");
      assert.equal(browserFailed.toolName, "browser_act");
      assert.equal(browserFailed.detail, "batch (3步: click→fill→press)");

      // Verify turn.steps contains no leaked secrets and no duplicate entries for the same toolCallId
      assert.equal(res.steps.length, 4, `Expected 4 unique recorded steps, got ${JSON.stringify(res.steps)}`);
      for (const s of res.steps) {
        assert.ok(!s.includes("topsecret_token_999"), "No Bearer secret in res.steps");
        assert.ok(!s.includes("AIzaSyExampleKey1234567890"), "No AIza secret in res.steps");
      }
    } finally {
      await runner.close();
    }
  });
});
