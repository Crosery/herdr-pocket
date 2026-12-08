import assert from "node:assert/strict";
import test from "node:test";
import { chooseVisible, pickerRows } from "../src/modelPicker.ts";
import { getBuiltinSlashCommands, ALL_KNOWN_HARNESS_IDS } from "@herdr-pocket/protocol";
test("provider-qualified selection requires an exact option and re-reads cursor before Enter", async () => {
  let current = 0,
    read = 0;
  const actions: string[] = [];
  await chooseVisible(
    "model",
    "p2/m",
    async () => {
      read++;
      return (
        "Select Model\n" + ["p1/m", "p2/m"].map((v, i) => (current === i ? "❯ " : "  ") + (i + 1) + ". " + v).join("\n")
      );
    },
    async (keys) => {
      actions.push(...keys);
      if (keys[0] === "down") current = 1;
    },
  );
  assert.deepEqual(actions, ["down", "enter"]);
  assert.equal(read, 2);
});
test("permission prompts and ordinary transcript lines are not model picker state", () => {
  assert.deepEqual(pickerRows("Agent: choose a model\n❯ 1. x\n  2. y", "model"), []);
  assert.deepEqual(pickerRows("Select Model\nAllow once?\n❯ 1. x\n  2. y", "model"), []);
});
test("all registered harnesses have a catalog model command", () => {
  for (const h of ALL_KNOWN_HARNESS_IDS)
    assert.ok(
      getBuiltinSlashCommands(h).some((x) => x.name === "/model"),
      h,
    );
});

import { setAgentModelAndThinking } from "../src/models.ts";
import type { Agent } from "@herdr-pocket/protocol";
test("invalid multi-line selector and unsupported effort cause no writes", async () => {
  let writes = 0;
  const transport = {
    hc: {
      send: async () => {
        writes++;
      },
      input: async () => {
        writes++;
      },
      keys: async () => {
        writes++;
      },
      snapshotText: async () => "",
    },
  };
  const a = { harness: "qwen", source: "hc", localId: "test", isShell: false } as Agent;
  await assert.rejects(setAgentModelAndThinking(a, { modelId: "a\nb" }, transport));
  await assert.rejects(setAgentModelAndThinking(a, { thinkingLevel: "high" }, transport));
  assert.equal(writes, 0);
});

test("all registered harnesses submit their declared selector through an isolated transport", async () => {
  const model = "test-model-one";
  await Promise.all(
    ALL_KNOWN_HARNESS_IDS.map(async (harness) => {
      let panel = "",
        confirmed = false;
      const lines: string[] = [];
      const hc = {
        send: async (_id: string, line: string) => {
          lines.push(line);
          if (line === "/model" || line === "/models") panel = "model";
        },
        keys: async (_id: string, keys: string[]) => {
          assert.deepEqual(keys, ["enter"], harness);
          if (panel === "model") {
            confirmed = true;
            panel = "effort";
          } else panel = "";
        },
        input: async () => {},
        snapshotText: async () =>
          panel === "model"
            ? "Select Model\n❯ 1. test-model-one\n  2. other"
            : panel === "effort"
              ? "Select Reasoning Effort\n❯ 1. medium\n  2. high"
              : "",
      };
      const agent = { source: "hc", localId: "fixture", harness, isShell: false } as Agent;
      await setAgentModelAndThinking(agent, { modelId: model }, { hc });
      assert.ok(confirmed || lines.some((l) => l.includes(model)), harness + ": no matched target");
    }),
  );
});
