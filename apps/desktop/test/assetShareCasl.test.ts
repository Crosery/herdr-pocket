import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import { subject } from "@casl/ability";
import {
  buildCaslAbilityFromTree,
  computeShareDiff,
  evaluateTreePermissions,
  type AssetTreeNodeData,
  type RuleMap,
} from "../src/components/assetShare/caslAbility.ts";
import { computeHorizontalTreeLayout } from "../src/components/assetShare/horizontalLayout.ts";

const SAMPLE_TREE: readonly AssetTreeNodeData[] = [
  {
    uri: "asset://srv_local",
    kind: "server",
    label: "自建中继",
    keyEpoch: 1,
    children: [
      {
        uri: "asset://srv_local/default/dev_studio",
        kind: "device",
        label: "Studio 工作站",
        keyEpoch: 3,
        children: [
          {
            uri: "asset://srv_local/default/dev_studio/space_work",
            kind: "space",
            label: "研发空间",
            keyEpoch: 2,
            children: [],
          },
          {
            uri: "asset://srv_local/default/dev_studio/space_secrets",
            kind: "space",
            label: "机密空间",
            keyEpoch: 5,
            children: [],
          },
        ],
      },
    ],
  },
];

describe("Desktop AssetShare CASL Projection & Tri-State Diff", () => {
  it("computes tri-state indeterminate parent when a child is explicitly forbidden", () => {
    const rules: RuleMap = {
      "asset://srv_local/default/dev_studio": {
        effect: "permit",
        role: "collaborate",
        redact: "masked_secrets",
        ttl: "24h",
        policyId: "shg_dev",
      },
      "asset://srv_local/default/dev_studio/space_secrets": {
        effect: "forbid",
        role: "observe",
        redact: "metadata_only",
        ttl: "never",
        policyId: "shf_secret",
      },
    };

    const eff = evaluateTreePermissions(SAMPLE_TREE, rules);
    assert.equal(eff.get("asset://srv_local/default/dev_studio")?.decision, "ALLOW");
    assert.equal(eff.get("asset://srv_local/default/dev_studio")?.checkState, "indeterminate");
    assert.equal(eff.get("asset://srv_local/default/dev_studio/space_work")?.decision, "ALLOW");
    assert.equal(eff.get("asset://srv_local/default/dev_studio/space_secrets")?.decision, "DENY");
    assert.equal(eff.get("asset://srv_local/default/dev_studio/space_secrets")?.blockedByUri, "asset://srv_local/default/dev_studio/space_secrets");

    const ability = buildCaslAbilityFromTree(SAMPLE_TREE, rules);
    assert.equal(ability.can("asset.view", subject("Space", { uri: "asset://srv_local/default/dev_studio/space_work" })), true);
    assert.equal(ability.can("asset.view", subject("Space", { uri: "asset://srv_local/default/dev_studio/space_secrets" })), false);
    assert.ok(ability.rules.some((r) => r.inverted === true && r.conditions?.uri === "asset://srv_local/default/dev_studio/space_secrets"));
    assert.ok(ability.rules.some((r) => r.inverted === true && r.fields?.includes("apiKeys")));
  });

  it("produces reversible plain-language staged diffs", () => {
    const committed: RuleMap = {
      "asset://srv_local/default/dev_studio": {
        effect: "permit",
        role: "observe",
        redact: "summary_only",
        ttl: "24h",
        policyId: "shg_1",
      },
    };
    const draft: RuleMap = {
      ...committed,
      "asset://srv_local/default/dev_studio/space_secrets": {
        effect: "forbid",
        role: "observe",
        redact: "metadata_only",
        ttl: "never",
        policyId: "shf_1",
      },
    };

    const diff = computeShareDiff(SAMPLE_TREE, committed, draft);
    assert.equal(diff.items.length, 1);
    assert.equal(diff.items[0]?.changeKind, "add_forbid");
    assert.ok(diff.headline.includes("排除 1 项"));

    const reset = computeShareDiff(SAMPLE_TREE, committed, committed);
    assert.equal(reset.items.length, 0);
  });

  it("uses Pocket primitives only (zero native select/checkbox/window.confirm)", () => {
    const src = readFileSync(resolve(import.meta.dirname, "../src/components/assetShare/AssetSharePanel.tsx"), "utf8");
    assert.equal(/<select[\s>]/i.test(src), false);
    assert.equal(/type=["']checkbox["']/i.test(src), false);
    assert.equal(/window\.(confirm|alert|prompt)/.test(src), false);
    assert.equal(/\p{Extended_Pictographic}/u.test(src), false);
  });

  it("computes non-overlapping left-to-right horizontal Bezier tree layout", () => {
    const layout = computeHorizontalTreeLayout(SAMPLE_TREE, new Set());
    assert.equal(layout.nodes.length, 4);
    assert.equal(layout.edges.length, 3);
    const root = layout.nodes.find((n) => n.node.kind === "server")!;
    const dev = layout.nodes.find((n) => n.node.kind === "device")!;
    const spaces = layout.nodes.filter((n) => n.node.kind === "space");
    assert.ok(root.x < dev.x);
    assert.ok(dev.x < spaces[0]!.x);
    assert.equal(spaces[0]!.x, spaces[1]!.x);
    assert.ok(spaces[1]!.y >= spaces[0]!.y + spaces[0]!.height);
    assert.ok(layout.edges.every((e) => e.pathD.startsWith("M ") && e.pathD.includes(" C ")));

    const collapsed = computeHorizontalTreeLayout(SAMPLE_TREE, new Set(["asset://srv_local/default/dev_studio"]));
    assert.equal(collapsed.nodes.length, 2);
    assert.equal(collapsed.edges.length, 1);
  });
});
