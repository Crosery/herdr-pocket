import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Agent } from "@herdr-pocket/protocol";
import { assertCodexComposer } from "../src/codexEffort.ts";
import { Host } from "../src/host.ts";
import { checkModelComposer } from "../src/modelComposer.ts";
import { chooseOpenCodeModel } from "../src/modelPicker.ts";
import type { SwitchTransport } from "../src/models.ts";
import { verifyModelScreens, verifyModelSwitch } from "../src/modelSwitchVerifier.ts";
import { projectModelReadback, reconcilePostSwitchObservedModel } from "../src/observedModels.ts";

const old = "claude-sonnet-4";
const target = "claude-opus-4";
const request = { modelId: target };
const screen = (model: string, input = "") => ["────────", "> " + input, "────────", model + " | high"].join("\n");
const before = screen(old);

test("old model, conflicting receipt, request echo, unqualified provider and explicit fallback cannot confirm", () => {
  for (const after of [before, "/model " + target + "\n" + before, "Model changed to " + target + "\n" + before, "Model changed to another\n" + screen(target)]) {
    assert.equal(verifyModelScreens(before, after, request, "claude").status, "dispatched_unconfirmed");
  }
  assert.equal(verifyModelScreens(before, "Falling back to " + old, request, "claude").status, "fallback");
  assert.equal(verifyModelScreens(before, screen(target), { ...request, thinkingLevel: "low" }, "claude").ok, false);
  assert.equal(verifyModelScreens(before, screen(target), { modelId: "chosen/" + target }, "claude").ok, false);
  const folded = verifyModelScreens("> ", "Switched model to gemini-pro-high\n> ", {
    modelId: "gemini-pro-high", thinkingLevel: "high",
  }, "gemini");
  assert.equal(folded.appliedEffort, "high");
  assert.deepEqual(reconcilePostSwitchObservedModel({
    requestedModel: "chosen/" + target, previousModel: "previous/" + target, observed: { currentModel: target },
  }), {});
});

test("both terminal transports verify a single-line slash command, recheck before Enter and honor explicit rejection", async () => {
  for (const source of ["hc", "herdr"] as const) {
    for (const refusal of [true, false]) {
      let text = before;
      const calls: string[] = [];
      const submit = () => {
        calls.push("enter");
        text = refusal ? "Invalid model\n" + screen(target) : screen(target);
      };
      const io: SwitchTransport = {
        hc: {
          snapshotText: async () => text,
          input: async () => assert.fail("must not clear input"),
          keys: async () => assert.fail("unrelated keys"),
          send: async (_id, line, enter, opts) => {
            assert.equal(source, "hc");
            assert.equal(opts?.bracketedPaste, false);
            assert.equal(enter, true);
            calls.push(line);
            text = screen(old, line);
            assert.ok(opts.beforeEnter);
            await opts.beforeEnter();
            submit();
          },
        },
        herdr: {
          read: async () => ({ text }),
          send: async (_id, line, enter) => {
            assert.equal(source, "herdr");
            assert.equal(enter, false);
            calls.push(line);
            text = screen(old, line);
          },
          keys: async (_id, keys) => { assert.deepEqual(keys, ["enter"]); submit(); },
        },
      };
      const agent = { source, localId: "pane", harness: "claude", model: old } as Agent;
      const { outcome } = await verifyModelSwitch(agent, request, io);
      assert.equal(outcome?.status, refusal ? "rejected" : "confirmed");
      assert.deepEqual(calls, ["/model " + target, "enter"]);
      assert.equal(outcome?.appliedModel, refusal ? undefined : target);
    }
  }
});

test("multiline drafts, unknown surfaces and a concurrent edit before Enter abort", async () => {
  for (const text of [screen(old, "draft"), screen(old, "\n  second line"), screen(old, "draft\n> "), "$ ", "", "Working…"]) {
    assert.throws(() => checkModelComposer(text, "claude"), /草稿/);
  }
  let text = before;
  await assert.rejects(verifyModelSwitch({ source: "hc", localId: "pane", harness: "claude" } as Agent, request, {
    hc: {
      snapshotText: async () => text,
      input: async () => assert.fail("never clear drafts"),
      keys: async () => assert.fail("unexpected keys"),
      send: async (_id, line, _enter, opts) => {
        text = screen(old, line + " draft");
        await opts?.beforeEnter?.();
        assert.fail("must stop before Enter");
      },
    },
  }), /草稿/);
});

test("Codex accepts indented dim input and validates the actual edited cursor column", () => {
  const prefix = "   ›   ";
  const placeholder = "Ask a follow-up question";
  const command = "/model --reasoning=high";
  const snapshot = (input: string, column: number, sgr = "") => ({
    text: prefix + input, ansi: prefix + sgr + input, rows: 1, cols: prefix.length + input.length,
    cursor: { x: column, y: 0, visible: true },
  });
  assertCodexComposer(snapshot(placeholder, prefix.length, "\x1b[2;48:2::0:0:0m"));
  assertCodexComposer(snapshot(command, prefix.length + command.length), command);
  assert.throws(() => assertCodexComposer(snapshot(command, command.length), command));
  assert.throws(() => assertCodexComposer(snapshot(placeholder, prefix.length, "\x1b[38:2::2:2:2m")));
});

test("OpenCode waits for a unique highlighted exact provider even when the target row is visible", async () => {
  const samples = ["", "chosen/model", "› other/model\n  chosen/model", "› chosen/model"];
  let reads = 0;
  const actions: string[] = [];
  await chooseOpenCodeModel("chosen/model", async () => {
    assert.ok(reads < samples.length);
    return "Select Model\n" + samples[reads++];
  }, async filter => { actions.push(filter); }, async keys => { actions.push(...keys); });
  assert.equal(reads, samples.length);
  assert.deepEqual(actions, ["model", "enter"]);
});

test("agent.create gates the first task on post-start verification, including a supported or rejected variant", async t => {
  const home = mkdtempSync(join(tmpdir(), "pocket-first-turn-"));
  const originalHome = process.env.HOME;
  process.env.HOME = home;
  t.after(() => {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    rmSync(home, { recursive: true, force: true });
  });
  const host = new Host({
    config: { server: "https://pocket.example.com", token: "fixture", deviceId: "fixture", name: "fixture" },
    autoStartUniflo: false, log: () => {},
  });
  t.after(() => host.stop());
  host.sources = ["hc"];
  const launcher = "gemini";
  const address = "fixture";
  host["firstTaskOptions"] = { minMs: 0, stableMs: 0 };
  host["launchersCache"] = { at: Date.now(), list: Promise.resolve([{ id: launcher, label: launcher, takesTask: true }]) };
  host.app.create = async opts => {
    assert.equal(opts.task, undefined);
    return { space: "space", tab: "tab", terminal: address };
  };
  host.hc.list = async () => {};
  host["refreshNames"] = async () => {};
  host["publishNow"] = () => {};
  host.hc.terminals.set(address, {
    address, foreground: { pid: process.pid, argv: [launcher] }, status: { app: launcher, state: "idle" },
  });
  host.hc.read = async () => ({ text: "> " });
  host.hc.snapshotText = async () => "> ";
  const sent: string[] = [];
  host.hc.send = async (_id, line) => { sent.push(line); };
  const result = await host["handlers"]["agent.create"]({
    launcher, folder: home, model: "gemini-pro", effort: "high", task: "first turn",
  }, "viewer");
  assert.equal(result.task, "failed");
  assert.equal(result.modelOutcome?.ok, false);
  assert.deepEqual(sent, []);

  for (const reply of ["Invalid model", "Switched model to fixture-high"]) {
    const task = "first turn";
    let text = "> ";
    const commands: string[] = [];
    host.hc.snapshotText = async () => text;
    host.hc.send = async (_pane, line, _enter, opts) => {
      commands.push(line);
      if (line === task) return;
      text = "> " + line;
      await opts?.beforeEnter?.();
      text = reply + "\n> ";
    };
    const next = await host["handlers"]["agent.create"]({
      launcher, folder: home, model: "fixture-low", effort: "high", task,
    }, "viewer");
    const accepted = reply.startsWith("Switched");
    assert.equal(next.modelOutcome?.status, accepted ? "confirmed" : "rejected");
    assert.equal(next.task, accepted ? "typed" : "failed");
    assert.deepEqual(commands, ["/model set fixture-high", ...(accepted ? [task] : [])]);
  }
});


test("a bare readback cannot borrow the provider or effort of the previous agent projection", () => {
  const agent = { harness: "codex", model: "provider/model", thinkingLevel: "high" } as Agent;
  const result = { harness: agent.harness, models: [], canSwitch: true };
  const bare = projectModelReadback(result, agent, { currentModel: "model", currentThinking: "high" });
  assert.equal(bare.stale, true);
  const exact = projectModelReadback(result, agent, { currentModel: agent.model });
  assert.equal(exact.stale, false);
  assert.equal(exact.currentThinking, undefined);
});
