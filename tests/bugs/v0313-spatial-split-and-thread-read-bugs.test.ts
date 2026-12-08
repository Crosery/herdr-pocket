/**
 * Permanent regression & adversarial boundary suite for v0.3.13:
 * - Exact equal-area 1/N grid planning across Hostd (`spatialLayout.ts`) and Desktop (`splitTree.ts` + `shellStore.ts`)
 * - Bound-tab isolation, stack-inactive visibility, fixed-px/mod/hidden fail-closed invariants
 * - T3Code-grade 30,000 UTF-8 byte thread transcript budgeting, surrogate safety, secret/reasoning stripping, session-pin verification
 * - Skill <= 40-line budget & Desktop Cmd+K rebalance command registration
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Agent, ConvEvent, HerdrDoc, HerdrDocNode } from "@herdr-pocket/protocol";
import {
  AREA_MATCH_EPSILON,
  SPATIAL_ERROR_CODES,
  SpatialControlError,
  THREAD_READ_RESULT_MAX_BYTES,
  clipUtf8CodepointSafe,
  encodeThreadPointer,
  findBoundTabInHerdrDoc,
  formatBudgetedThreadEvents,
  inspectHerdrDocSpatialLayout,
  inspectHerdrTabLayout,
  parseGridSpec,
  planEqualAreaGrid,
  rebalanceHerdrTabRoot,
} from "../../apps/hostd/src/spatialLayout.ts";
import { renderHrpSkillBundle } from "../../apps/hostd/src/hrpSkill.ts";
import {
  computeSplitLayout,
  equalizeSplitWeights,
  insertSplitLeaf,
  listLeaves,
  rebalanceSplitNode,
  type SplitLeafNode,
  type SplitNode,
} from "../../apps/desktop/src/shell/splitTree.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function block(id: string, terminal: string, weight = 1): HerdrDocNode {
  return { id, type: "block", size: { weight }, content: { terminal } };
}

function desktopLeaf(id: string, key: string, weight = 1): SplitLeafNode {
  return { type: "leaf", id, weight, content: { kind: "agent", agentKey: key } };
}

function makeAgent(localId: string, opts: Partial<Agent> = {}): Agent {
  return {
    deviceId: "dev1",
    key: `dev1/hc:${localId}`,
    localId,
    source: "hc",
    harness: "claude",
    status: "idle",
    isShell: false,
    updatedAt: 1_700_000_000_000,
    cwd: "/repo",
    ...opts,
  };
}

describe("v0.3.13 B-313-SPATIAL-01: Hostd & Desktop equal-area 1/N grid parity (no recursive-halving slivers)", () => {
  test("Hostd rebalanceHerdrTabRoot and Desktop rebalanceSplitNode produce identical exact 1/N areas for N=1..12", () => {
    for (let n = 1; n <= 12; n += 1) {
      let herdrRoot: HerdrDocNode = block("p1", "t1");
      let deskRoot: SplitNode = desktopLeaf("p1", "dev1/hc:t1");

      for (let i = 2; i <= n; i += 1) {
        herdrRoot = {
          id: `s${i}`,
          type: i % 2 === 0 ? "row" : "column",
          children: [herdrRoot, block(`p${i}`, `t${i}`)],
        };
        deskRoot = insertSplitLeaf(
          deskRoot,
          `p${i - 1}`,
          i % 2 === 0 ? "right" : "down",
          desktopLeaf(`p${i}`, `dev1/hc:t${i}`),
        );
      }

      const hReb = rebalanceHerdrTabRoot(herdrRoot);
      const hLayout = inspectHerdrTabLayout({
        deviceId: "dev1",
        spaceId: "sp1",
        spaceName: "sp1",
        tabId: "tb1",
        tabName: "tb1",
        revision: 1,
        root: hReb.root,
        selfLocalId: "t1",
        selfPaneId: "p1",
        selfVisibility: "visible",
        agentByLocalId: new Map(),
      });

      const dReb = rebalanceSplitNode(deskRoot);
      const dLayout = computeSplitLayout(dReb, null, 0);

      assert.equal(hLayout.panes.length, n, `Hostd N=${n} count`);
      assert.equal(dLayout.leaves.length, n, `Desktop N=${n} count`);

      const expectedArea = 1 / n;
      for (const p of hLayout.panes) {
        const area = p.rect![2] * p.rect![3];
        assert.ok(Math.abs(area - expectedArea) <= AREA_MATCH_EPSILON, `Hostd N=${n} pane ${p.paneId} area=${area}`);
      }
      for (const l of dLayout.leaves) {
        const area = l.unit.w * l.unit.h;
        assert.ok(Math.abs(area - expectedArea) <= AREA_MATCH_EPSILON, `Desktop N=${n} leaf ${l.leaf.id} area=${area}`);
      }

      // Verify N=5 specifically uses hole-free 3+2 (top row 3/5 height x 1/3 width = 1/5, bottom 2/5 x 1/2 = 1/5)
      if (n === 5) {
        assert.deepEqual(hReb.plan.rowCounts, [3, 2]);
        assert.equal(dReb.type, "split");
        assert.equal(dReb.axis, "column");
        assert.equal(dReb.children.length, 2);
        assert.equal(dReb.children[0]!.weight, 3);
        assert.equal(dReb.children[1]!.weight, 2);
      }
    }
  });

  test("Desktop rebalanceSplitNode supports explicit 3x2 grid without breaking existing equalizeSplitWeights", () => {
    let root: SplitNode = desktopLeaf("p1", "dev1/hc:t1");
    for (let i = 2; i <= 6; i += 1) {
      root = insertSplitLeaf(root, `p${i - 1}`, "right", desktopLeaf(`p${i}`, `dev1/hc:t${i}`));
    }

    // Existing equalizeSplitWeights keeps the flat 1x6 row intact (preserving legacy behavior!)
    const eq = equalizeSplitWeights(root);
    assert.equal(eq.type, "split");
    assert.equal(eq.axis, "row");
    assert.equal(eq.children.length, 6);

    // New rebalanceSplitNode rearranges into exact 3x2 (3 columns x 2 rows) preserving all 6 original IDs!
    const reb = rebalanceSplitNode(root, { cols: 3, rows: 2 });
    assert.equal(reb.type, "split");
    assert.equal(reb.axis, "column");
    assert.equal(reb.children.length, 2);
    assert.deepEqual(
      listLeaves(reb).map((l) => l.id),
      ["p1", "p2", "p3", "p4", "p5", "p6"],
    );
    const layout = computeSplitLayout(reb, null, 0);
    for (const l of layout.leaves) {
      assert.ok(Math.abs(l.unit.w - 1 / 3) <= AREA_MATCH_EPSILON);
      assert.ok(Math.abs(l.unit.h - 1 / 2) <= AREA_MATCH_EPSILON);
    }

    // Grid mismatch throws GRID_SIZE_MISMATCH
    assert.throws(() => rebalanceSplitNode(root, { cols: 2, rows: 2 }), /GRID_SIZE_MISMATCH/);

    // Verify DesktopShell Cmd+K registers the grid rebalance command cleanly
    const desktopShellSrc = readFileSync(resolve(REPO_ROOT, "apps/desktop/src/shell/DesktopShell.tsx"), "utf8");
    assert.match(desktopShellSrc, /规整当前页签分屏（等分网格）/);
    assert.match(desktopShellSrc, /rebalanceTabSplits\(ref\.tab\.id\)/);
  });
});

describe("v0.3.13 B-313-SPATIAL-02: Bound-tab isolation, stack-inactive visibility, and un-rebalanceable guards", () => {
  test("findBoundTabInHerdrDoc binds strictly to caller's tab and never follows activeSpaceId/activeTabId", () => {
    const doc: HerdrDoc = {
      activeSpaceId: "sp-fg",
      spaces: [
        {
          id: "sp-fg",
          name: "same-name",
          folder: "/repo",
          activeTabId: "tb-fg",
          tabs: [{ id: "tb-fg", name: "same-tab", active: true, root: block("fg1", "t-fg") }],
        },
        {
          id: "sp-bg",
          name: "same-name",
          folder: "/repo",
          tabs: [
            {
              id: "tb-bg",
              name: "same-tab",
              active: false,
              root: {
                id: "r1",
                type: "row",
                children: [
                  block("p1", "t-peer"),
                  {
                    id: "stk1",
                    type: "stack",
                    active: "p2",
                    children: [block("p2", "t-front"), block("p3", "t-self-bg")],
                  },
                ],
              },
            },
          ],
        },
      ],
    };

    const bound = findBoundTabInHerdrDoc(doc, "t-self-bg");
    assert.ok(bound);
    assert.equal(bound.space.id, "sp-bg");
    assert.equal(bound.tab.id, "tb-bg");
    assert.equal(bound.selfPaneId, "p3");
    assert.equal(bound.selfVisibility, "stack-inactive");

    const layout = inspectHerdrDocSpatialLayout(doc, {
      deviceId: "dev1",
      revision: 7,
      selfLocalId: "t-self-bg",
      agentByLocalId: new Map([
        ["t-peer", makeAgent("t-peer")],
        ["t-front", makeAgent("t-front")],
        ["t-self-bg", makeAgent("t-self-bg")],
      ]),
    });
    assert.ok(layout);
    assert.equal(layout.selfVisibility, "stack-inactive");
    assert.equal(layout.stackedInactiveCount, 1);
    assert.equal(layout.panes.some((p) => p.isSelf), false, "visible active page must NEVER be mislabeled as *YOU");
    assert.doesNotMatch(layout.ascii, /\*YOU/);
  });

  test("unrebalanceable fixed-px, mod, and hidden trees fail closed with changed:false", () => {
    const cases: HerdrDocNode[] = [
      { id: "r1", type: "row", children: [{ id: "px1", type: "block", size: { px: 240 }, content: { terminal: "t1" } }, block("p2", "t2")] },
      { id: "r2", type: "row", children: [{ id: "m1", type: "block", content: { mod: "git-tree" } }, block("p2", "t2")] },
      { id: "r3", type: "row", children: [{ ...block("h1", "t1"), hidden: true }, block("p2", "t2")] },
    ];
    for (const root of cases) {
      assert.throws(
        () => rebalanceHerdrTabRoot(root),
        (err: unknown) =>
          err instanceof SpatialControlError &&
          err.code === SPATIAL_ERROR_CODES.UNREBALANCEABLE_LAYOUT &&
          err.changed === false,
      );
    }

    assert.throws(
      () => planEqualAreaGrid(5, parseGridSpec("3x2")),
      (err: unknown) =>
        err instanceof SpatialControlError &&
        err.code === SPATIAL_ERROR_CODES.GRID_SIZE_MISMATCH &&
        err.changed === false,
    );
  });
});

describe("v0.3.13 B-313-THREAD-03 & B-313-SKILL-04: 30KB UTF-8 thread budget, redaction, and SKILL.md <= 40 lines", () => {
  test("oversized CJK/emoji thread strictly obeys 30,000 UTF-8 bytes, strips reasoning/secrets, and preserves codepoints", () => {
    const ptr = encodeThreadPointer({ deviceId: "dev1", agentKey: "dev1/hc:t2", sessionKey: "codex:s99" });
    const events: ConvEvent[] = [
      { id: "ev-r", session: "codex:s99", ts: 100, kind: "reasoning", text: "SECRET_REASONING_BLOCK" },
      {
        id: "ev-tc",
        session: "codex:s99",
        ts: 101,
        kind: "tool_call",
        call_id: "call1",
        name: "deploy",
        input: { token: ["sk", "secret-must-not-leak-1111111111111111"].join("-") },
      },
      {
        id: "ev-big",
        session: "codex:s99",
        ts: 102,
        kind: "assistant_message",
        text: "结论：开启缓存。Authorization: Bearer hp_secret_must_not_leak_abc " + "测试🔥".repeat(8_000),
      },
    ];

    const res = formatBudgetedThreadEvents({
      sessionRef: {
        deviceId: "dev1",
        agentKey: "dev1/hc:t2",
        sessionKey: "codex:s99",
        harness: "codex",
        title: "Worker",
        threadPointer: ptr,
      },
      rawEvents: events,
      maxBytes: 999_999,
    });

    const serialized = JSON.stringify(res);
    const bytes = Buffer.byteLength(serialized, "utf8");
    assert.ok(bytes <= THREAD_READ_RESULT_MAX_BYTES, `serialized=${bytes} > 30000`);
    assert.equal(res.bytesUsed, bytes);
    assert.equal(res.truncated, true);
    assert.ok(res.nextBefore?.startsWith("msg:ev-big:"));
    assert.doesNotMatch(serialized, /SECRET_REASONING_BLOCK/);
    assert.doesNotMatch(serialized, /sk-secret-must-not-leak/);
    assert.doesNotMatch(serialized, /hp_secret_must_not_leak/);
    assert.equal(Buffer.from(res.events[0]!.text, "utf8").toString("utf8"), res.events[0]!.text);

    // Deterministic surrogate-pair boundary sweep across small budgets
    const sample = "A中🚀B文🎉C".repeat(10);
    for (let b = 4; b <= 40; b += 1) {
      const c1 = clipUtf8CodepointSafe(sample, b, { fromEnd: false });
      const c2 = clipUtf8CodepointSafe(sample, b, { fromEnd: true });
      assert.ok(Buffer.byteLength(c1.text, "utf8") <= b);
      assert.ok(Buffer.byteLength(c2.text, "utf8") <= b);
      assert.equal(Buffer.from(c1.text, "utf8").toString("utf8"), c1.text);
      assert.equal(Buffer.from(c2.text, "utf8").toString("utf8"), c2.text);
    }
  });

  test("hrpSkill SKILL.md stays <= 40 lines with Codex routing guide and negative trigger boundary", () => {
    const bundle = renderHrpSkillBundle();
    assert.ok(bundle.lines <= 40, `SKILL.md lines=${bundle.lines} > 40`);
    assert.match(bundle.skillMd, /Locate yourself or inspect this tab: use `hrp where`/);
    assert.match(bundle.skillMd, /To grow this tab to N equal panes, use `hrp split --panes N`/);
    assert.match(bundle.skillMd, /To rearrange existing panes only, use `hrp tab rebalance`/);
    assert.match(bundle.skillMd, /Reading does not contact the colleague\./);
    assert.match(bundle.skillMd, /Do NOT trigger for general coding/i);
  });
});
