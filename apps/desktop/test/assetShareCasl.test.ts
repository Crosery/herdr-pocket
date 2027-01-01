import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  collectText, createDesktopInteractiveHost, createVirtualDesktopJsxRuntimeSource,
  createVirtualDesktopReactSource, createVirtualDesktopUiStubs, findNodes, installDesktopTsxHooks,
} from "./_t077InteractiveTsxHelper.mjs";
import { subject } from "@casl/ability";
import {
  buildCaslAbilityFromTree,
  computeShareDiff,
  evaluateTreePermissions,
  type AssetTreeNodeData,
  type RuleMap,
} from "../src/components/assetShare/caslAbility.ts";
import { computeHorizontalTreeLayout } from "../src/components/assetShare/horizontalLayout.ts";

const host = createDesktopInteractiveHost();
Object.assign(globalThis, { __desktopAssetHost: host });
installDesktopTsxHooks({
  namespace: "desktop-asset-share",
  stubs: {
    react: createVirtualDesktopReactSource("__desktopAssetHost"),
    "react/jsx-runtime": createVirtualDesktopJsxRuntimeSource(),
    ...createVirtualDesktopUiStubs(),
  },
});

const { createElement } = await import("react");
const { AssetSharePanel } = await import("../src/components/assetShare/AssetSharePanel.tsx");
const { ToastProvider } = await import("../src/components/PocketUI.tsx");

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

  it("uses Pocket primitives only (zero native select/checkbox/window.confirm)", (t) => {
    const initialRules: RuleMap = {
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
    host.reset();
    const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    const forbidden = () => { throw new Error("unexpected native dialog"); };
    Object.assign(globalThis, { window: Object.assign(new EventTarget(), {confirm: forbidden, alert: forbidden, prompt: forbidden}) });
    t.after(() => {
      host.reset();
      if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
      else Reflect.deleteProperty(globalThis, "window");
    });
    const applied: { rules: RuleMap; diffCount: number }[] = [];
    const Panel = () => createElement(ToastProvider, null, createElement(AssetSharePanel, {
      initialTree: SAMPLE_TREE, initialRules, onApplyDraft: (change) => applied.push(change),
    }));
    const render = () => {
      const nodes = host.render(Panel);
      host.flushEffects();
      assert.equal(findNodes(nodes, (n: any) => n.tag === "select" || (n.tag === "input" && n.props.type === "checkbox")).length, 0);
      assert.equal(/\p{Extended_Pictographic}/u.test(collectText(nodes)), false);
      return nodes;
    };
    const layout = computeHorizontalTreeLayout(SAMPLE_TREE, new Set());
    const initial = render();
    const assets = findNodes(initial, (n: any) => n.props["data-testid"] === "asset-tree-node");
    assert.equal(assets.length, layout.nodes.length);
    for (const {node} of layout.nodes) {
      const item = assets.find((n: any) => n.props["data-node-uri"] === node.uri);
      assert.ok(item && collectText(item.children).includes(node.label));
    }
    const edges = findNodes(initial, (n: any) => n.tag === "path").map((n: any) => n.props.d);
    for (const edge of layout.edges) assert.ok(edges.includes(edge.pathD));
    // The production PocketSelect renders the role, redaction and TTL pickers
    // through the Radix adapters supplied by the shared interactive host.
    const selectors = findNodes(initial, (n: any) => n.props["data-radix"] === "select");
    assert.equal(selectors.length, 3);
    const find = (id: string) => findNodes(render(), (n: any) => n.props["data-testid"] === id)[0];
    const device = SAMPLE_TREE[0]!.children[0]!;
    const inherited = device.children.find(child => !initialRules[child.uri])!;
    const decision = () => findNodes(render(), (n: any) => n.props["data-node-uri"] === inherited.uri)[0].props["data-decision"];
    assert.equal(decision(), "ALLOW");
    assert.ok(!find("staged-diff-pill"));
    find(`tree-forbid-${device.uri}`).props.onClick();
    assert.equal(decision(), "DENY");
    find("reset-share-draft-btn").props.onClick();
    assert.equal(decision(), "ALLOW");
    assert.equal(applied.length, 0);
    assert.ok(!find("staged-diff-pill"));
    find(`tree-forbid-${device.uri}`).props.onClick();
    find("apply-share-draft-btn").props.onClick();
    assert.equal(applied.length, 1);
    assert.equal(applied[0]!.rules[device.uri]?.effect, "forbid");
    assert.equal(applied[0]!.diffCount, computeShareDiff(SAMPLE_TREE, initialRules, applied[0]!.rules).items.length);
    assert.equal(decision(), "DENY");
    assert.ok(!find("staged-diff-pill"));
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
