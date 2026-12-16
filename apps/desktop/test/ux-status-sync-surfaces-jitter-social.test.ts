import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import type { Agent } from "@herdr-pocket/protocol";
import { liveStore } from "../src/lib/store.ts";
import {
  acknowledgeAgentAndSpaceSiblings,
  collectSameSpaceDoneTargets,
} from "../src/lib/agentSeenOptimistic.ts";

const DESKTOP_SRC = resolve(import.meta.dirname, "../src");
const MOBILE_SRC = resolve(import.meta.dirname, "../../mobile/src");

function makeAgent(partial: Partial<Agent> & Pick<Agent, "key" | "localId" | "deviceId" | "where" | "status">): Agent {
  return {
    source: "hc",
    harness: "codex",
    title: partial.localId,
    cwd: "/tmp/demo",
    turn: 3,
    ...partial,
  };
}

describe("v0.3.34 UX upgrades: same-space done sync, sidebar/tab surface contrast, zero-jitter drawer, QR quick-connect", () => {
  it("synchronizes all same-space done sibling instances to idle when viewing one, leaving other spaces untouched", async () => {
    const a1 = makeAgent({ key: "dev/hc:t1", localId: "t1", deviceId: "dev", where: "herdr手机端 / 1", status: "done", turn: 5 });
    const a2 = makeAgent({ key: "dev/hc:t2", localId: "t2", deviceId: "dev", where: "herdr手机端 / 2", status: "done", turn: 6 });
    const a3 = makeAgent({ key: "dev/hc:t3", localId: "t3", deviceId: "dev", where: "herdr手机端 / 3", status: "done", turn: 7 });
    const otherSpace = makeAgent({ key: "dev/hc:t9", localId: "t9", deviceId: "dev", where: "弹唱 / 1", status: "done", turn: 2 });
    const workingSibling = makeAgent({ key: "dev/hc:t4", localId: "t4", deviceId: "dev", where: "herdr手机端 / 4", status: "working", turn: 8 });

    const prev = liveStore.get();
    liveStore.set({
      ...prev,
      agents: { dev: [a1, a2, a3, otherSpace, workingSibling] },
    });

    try {
      const targets = collectSameSpaceDoneTargets(liveStore.get().agents, a1);
      assert.deepEqual(
        targets.map((x) => x.key).sort(),
        ["dev/hc:t1", "dev/hc:t2", "dev/hc:t3"],
      );

      const seenCalls: Array<{ dev: string; agent: string; turn?: number }> = [];
      acknowledgeAgentAndSpaceSiblings(a1, async (dev, params) => {
        seenCalls.push({ dev, agent: params.agent, turn: params.turn });
        if (params.agent === "dev/hc:t3") throw new Error("transient fail on t3");
        return { ok: true };
      });

      // Immediately after dispatch, all 3 same-space done instances flip optimistically to idle,
      // while other-space done and same-space working stay untouched.
      const mid = new Map((liveStore.get().agents.dev ?? []).map((x) => [x.key, x.status]));
      assert.equal(mid.get("dev/hc:t1"), "idle");
      assert.equal(mid.get("dev/hc:t2"), "idle");
      assert.equal(mid.get("dev/hc:t3"), "idle");
      assert.equal(mid.get("dev/hc:t9"), "done");
      assert.equal(mid.get("dev/hc:t4"), "working");

      await new Promise((r) => setTimeout(r, 20));
      assert.equal(seenCalls.length, 3);
      const after = new Map((liveStore.get().agents.dev ?? []).map((x) => [x.key, x.status]));
      assert.equal(after.get("dev/hc:t1"), "idle");
      assert.equal(after.get("dev/hc:t2"), "idle");
      assert.equal(after.get("dev/hc:t3"), "done", "Failed RPC rolls back only the failed sibling");
      assert.equal(after.get("dev/hc:t9"), "done");
    } finally {
      liveStore.set(prev);
    }

    const agentsView = readFileSync(resolve(DESKTOP_SRC, "views/AgentsView.tsx"), "utf8");
    assert.match(agentsView, /const isActivelyViewed = visible;/);
    assert.match(agentsView, /acknowledgeAgentAndSpaceSiblings\(/);

    const mobileAgentPage = readFileSync(resolve(MOBILE_SRC, "app/agent/[key].tsx"), "utf8");
    assert.match(mobileAgentPage, /agentSpace\(a\) === spaceName/);
  });

  it("separates sidebar, tab strip, inactive tabs, and active tab surfaces cleanly in both light and dark themes", () => {
    const shellCss = readFileSync(resolve(DESKTOP_SRC, "styles/shell.css"), "utf8");
    assert.match(shellCss, /--v3-sidebar-bg:\s*#F3F4F7/);
    assert.match(shellCss, /--v3-tabbar-bg:\s*#EAEDF2/);
    assert.match(shellCss, /--v3-tab-idle-bg:/);
    assert.match(shellCss, /--v3-surface:\s*var\(--surface\)/);
    assert.match(shellCss, /\.v3-sidebar\s*\{[^}]*background:\s*var\(--v3-sidebar-bg\)/);
    assert.match(shellCss, /\.v3-tabs\s*\{[^}]*background:\s*var\(--v3-tabbar-bg\)/);
    assert.match(shellCss, /\.v3-tab\s*\{[^}]*background:\s*var\(--v3-tab-idle-bg\)/);
    assert.match(shellCss, /\.v3-tab\.active\s*\{[^}]*inset 0 -2px 0 var\(--v3-accent\)/);
  });

  it("eliminates leftward stage jitter during card/drawer transitions and scrollbar appearance", () => {
    const appCss = readFileSync(resolve(DESKTOP_SRC, "styles/app.css"), "utf8");
    assert.match(
      appCss,
      /\.is-centered-dot \.v3-asst-body:not\(\.is-exclusive\) > :is\(\.v3-dot-card, \.v3-dot-drawer\)\[data-motion="closing"\]\s*\{[^}]*position:\s*absolute/,
    );
    assert.match(appCss, /\.v3-dot-drawer \.v3-asst-inline-page\s*\{[^}]*scrollbar-gutter:\s*stable/);
    assert.match(appCss, /\.v3-dot-card\s*\{[^}]*scrollbar-gutter:\s*stable/);
  });

  it("provides QR quick-connect cards, live QR stage, credential guides, and security policy in social accounts with zero brand leaks", () => {
    const inline = readFileSync(resolve(DESKTOP_SRC, "components/AssistantInlineWorkspace.tsx"), "utf8");
    assert.match(inline, /data-testid="social-qr-quick-grid"/);
    assert.match(inline, /data-testid="social-qr-provision-stage"/);
    assert.match(inline, /social-qr-start-\$\{item\.platform\}/);
    assert.match(inline, /data-testid="social-account-inline-form"/);
    assert.match(inline, /默认白名单授权/);
    assert.doesNotMatch(inline, /\/v1\//);
  });
});
