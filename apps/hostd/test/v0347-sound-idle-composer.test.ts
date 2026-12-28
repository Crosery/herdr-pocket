import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { Host } from "../src/host.ts";
import type { HcTerminal } from "../src/hc.ts";

const hint = "Auto mode: edits & safe commands auto-approved (shift+tab to cycle)";
const border = "─".repeat(hint.length + 2);
const footer = "Gemini 4 Neon (High) · 22% ctx · idle";
const gray = "\x1b[0;38;5;8m";
function frame(mode: string, history = 0) {
  const prompt = "> " + hint + (mode === "editing" ? " draft" : "");
  const before = mode === "permission" ? "Proceed? [y/n]" : mode === "menu"
    ? "Choose an action\n❯ 1. Allow once\n  2. No\nEsc to cancel" : "完成。";
  const lines = [before, border, prompt, border, mode === "running" ? footer.replace("idle", "working") : footer];
  const text = Array.from({ length: history }, () => "older").concat(lines).join("\n");
  const color = mode === "human" ? "" : mode === "reset" ? gray + "\x1b[0m" : gray;
  const ansi = text.replace("> ", "\x1b[0;38;5;12m>\x1b[0m " + color).replace(hint, hint + "\x1b[0m");
  const y = before.split("\n").length + 1;
  return { text, ansi, cols: border.length, rows: y + 3, cursor: { x: mode === "moved" ? 3 : 2, y, visible: mode !== "hidden" } };
}

test("screen queue demotes only a proven idle mode hint; never a literal draft, active prompt, auth, stale scan or failure", async t => {
  const host = new Host({
    config: { deviceId: "host", name: "host", server: "https://pocket.example.com", token: randomUUID() },
    readOnly: true, autoStartUniflo: false, log: () => {},
  });
  t.after(() => host.stop());
  host.sources = ["hc"];
  host["publish"] = () => {};
  host["scheduleInteractionRescan"] = () => {};
  const terms = host.hc.terminals;
  const cases = ["unseen", "seen", "history", "auth", "error", "human", "reset", "editing", "moved", "hidden", "running", "permission", "menu", "superseded"];
  for (const address of cases) {
    const term: HcTerminal = {
      address, status: { app: "antigravity", state: address === "error" ? "error" : "blocked",
        kind: address === "auth" ? "auth" : "permission" }, state: "live",
      turn: 1, status_ms: Date.now(), labels: address === "seen" ? { "herdr.seen": "1" } : {},
    };
    terms.set(address, term);
  }
  host.hc.snapshotWithMeta = async address => {
    if (address === "superseded") terms.get(address)!.turn!++;
    return frame(address, address === "history" ? 9 : 0);
  };
  host.agents = host.collect();
  assert.equal(host.agents.length, cases.length);
  assert.ok(host.agents.every(a => a.status === "blocked"));
  await host["refreshScreenQueues"]();
  const after = new Map(host.collect().map(a => [a.localId, a]));
  for (const mode of cases) {
    const expected = mode === "unseen" || mode === "history" ? "done" : mode === "seen" ? "idle" : "blocked";
    assert.equal(after.get(mode)?.status, expected, mode);
    if (expected !== "blocked") {
      assert.equal(after.get(mode)?.statusKind, undefined);
      assert.equal(after.get(mode)?.interaction, undefined);
    }
  }
  assert.equal(after.get("error")?.errored, true);
  assert.equal(after.get("auth")?.statusKind, "auth");
  terms.get("seen")!.turn!++;
  assert.equal(host.collect().find(a => a.localId === "seen")?.status, "blocked", "old demotion must not follow the next turn");
});
