/**
 * Mobile AssetShareTree Runtime, CASL Projection & Interactive UI Regression Test.
 *
 * Run inside apps/mobile:
 *   node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --test test/mobileAssetShareTree.test.ts
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { subject as caslSubject } from "@casl/ability";
import type { MobileRuleMap } from "../src/components/MobileAssetShareTree.tsx";
import {
  collectText,
  createInteractiveReactHost,
  createVirtualJsxRuntimeSource,
  createVirtualReactHostSource,
  findNodes,
  installMobileTsxHooks,
  type RenderedNode,
} from "./_tsxRenderHelper.mjs";

const host = createInteractiveReactHost();
Object.assign(globalThis, { __b33ShareTreeHost: host });

installMobileTsxHooks({
  namespace: "b33-mobile-asset-share-tree",
  resolveOverride(specifier: string) {
    if (specifier.endsWith(".wasm") || specifier.startsWith("@cedar-policy/cedar-wasm")) {
      throw new Error("The Hermes sharing tree must run without a WebAssembly policy engine");
    }
    return undefined;
  },
  stubs: {
    react: createVirtualReactHostSource("__b33ShareTreeHost"),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    "react-native": `
      export const Pressable="button", ScrollView="scroll", Text="text", View="view";
      export const StyleSheet={create:o=>o,hairlineWidth:1};
      export const Alert={alert(){throw new Error("native prompt during share edit");}};
    `,
    "@expo/vector-icons": "export const Ionicons='icon';",
    "react-native-reanimated": "export const Easing={bezier:()=>v=>v};",
    "../theme/theme": `
      import { makePalette } from "../src/theme/tokens.ts";
      export const usePalette = () => makePalette(globalThis.__b33ShareTreeHost.isDark());
    `,
  },
});

const {
  isAssetUriDescendantOrEqual,
  parentAssetUri,
  parseAssetUri,
  stricterRedactionProfile,
} = await import("@herdr-pocket/protocol");
const {
  MobileAssetShareTree,
  buildMobileCaslAbility,
  countMobileDraftDiff,
  evaluateMobileTreePermissions,
} = await import("../src/components/MobileAssetShareTree.tsx");

const EMOJI_RE = /\p{Extended_Pictographic}/u;

const SAMPLE_TREE = [
  {
    uri: "asset://srv_local",
    kind: "server" as const,
    label: "自建中继服务器",
    keyEpoch: 1,
    children: [
      {
        uri: "asset://srv_local/default/dev_studio",
        kind: "device" as const,
        label: "Studio 工作站",
        keyEpoch: 3,
        children: [
          {
            uri: "asset://srv_local/default/dev_studio/space_work",
            kind: "space" as const,
            label: "日常研发空间",
            keyEpoch: 2,
            children: [],
          },
          {
            uri: "asset://srv_local/default/dev_studio/space_secrets",
            kind: "space" as const,
            label: "机密密钥空间",
            keyEpoch: 5,
            children: [],
          },
        ],
      },
    ],
  },
];

const SAMPLE_RULES: MobileRuleMap = {
  "asset://srv_local/default/dev_studio": {
    effect: "permit" as const,
    role: "collaborate" as const,
    redact: "masked_secrets" as const,
    ttl: "24h" as const,
    policyId: "shg_dev_studio_01",
  },
  "asset://srv_local/default/dev_studio/space_secrets": {
    effect: "forbid" as const,
    role: "observe" as const,
    redact: "metadata_only" as const,
    ttl: "never" as const,
    policyId: "shf_secrets_deny_01",
  },
};

describe("Mobile AssetShareTree Guardrails & Parity", () => {
  it("uses pure-JS @casl/ability (zero WASM imports on Hermes)", () => {
    const devUri = "asset://srv_local/default/dev_studio";
    const workUri = "asset://srv_local/default/dev_studio/space_work";
    const secretUri = "asset://srv_local/default/dev_studio/space_secrets";

    assert.equal(parseAssetUri(workUri).kind, "space");
    assert.equal(parentAssetUri(workUri), devUri);
    assert.equal(isAssetUriDescendantOrEqual(workUri, devUri), true);
    assert.equal(isAssetUriDescendantOrEqual(secretUri, devUri), true);
    assert.equal(stricterRedactionProfile("masked_secrets", "metadata_only"), "metadata_only");

    const effective = evaluateMobileTreePermissions(SAMPLE_TREE, SAMPLE_RULES);
    assert.equal(effective.get(devUri)?.checkState, "indeterminate");
    assert.equal(effective.get(workUri)?.decision, "ALLOW");
    assert.equal(effective.get(workUri)?.inheritedFromUri, devUri);
    assert.equal(effective.get(secretUri)?.decision, "DENY");
    assert.equal(effective.get(secretUri)?.redact, "metadata_only");
    assert.equal(effective.get(secretUri)?.blockedByUri, secretUri);

    // Pure-JS @casl/ability projects forbid-overrides-permit with inverted rules
    const ability = buildMobileCaslAbility(SAMPLE_TREE, SAMPLE_RULES);
    assert.equal(ability.can("asset.view", caslSubject("Asset", { uri: workUri })), true);
    assert.equal(ability.can("agent.observe", caslSubject("Asset", { uri: workUri })), true);
    assert.equal(ability.can("asset.view", caslSubject("Asset", { uri: secretUri })), false);
    assert.equal(ability.can("agent.operate", caslSubject("Asset", { uri: secretUri })), false);
    assert.ok(
      ability.rules.some((r) => r.inverted === true && r.conditions?.uri === secretUri),
      "forbid must emit an inverted CASL rule bound to the denied URI",
    );
  });

  it("avoids Alert.alert and emojis while providing reversible diff pill copy", () => {
    const [device] = SAMPLE_TREE[0]!.children;
    const [work, secret] = device!.children;
    const expected = evaluateMobileTreePermissions(SAMPLE_TREE, SAMPLE_RULES);
    const checkbox = (n: RenderedNode) => n.props.accessibilityRole === "checkbox";
    const checked = (n: RenderedNode) => (n.props.accessibilityState as { checked: boolean | "mixed" }).checked;
    const label = (n: RenderedNode) => collectText(n.children).trim();
    const press = (node: RenderedNode) => {
      const action = node.props.onPress;
      if (typeof action !== "function") throw new Error("expected an actionable control");
      action();
    };
    // The remaining tree controls stay mounted during an edit. Discover new,
    // directly labelled actions by their appearance, not translated copy or order.
    const actions = (tree: RenderedNode[]) => findNodes(tree, (n) =>
      n.tag === "button" && typeof n.props.onPress === "function" && !!label(n) &&
      !findNodes(n.children, c => c.tag === "button").length && !n.props.accessibilityRole);
    for (const dark of [false, true]) {
      const outcomes = new Set<string>();
      const edit = () => {
        host.reset();
        host.setDark(dark);
        const saved: MobileRuleMap[] = [];
        const render = () => {
          const nodes = host.render(MobileAssetShareTree, {
            tree: SAMPLE_TREE, initialRules: SAMPLE_RULES,
            onApply: (rules: typeof saved[number]) => saved.push(rules),
          });
          assert.equal(EMOJI_RE.test(collectText(nodes)), false);
          return nodes;
        };
        const initial = render();
        for (const item of [device!, work!, secret!]) assert.ok(collectText(initial).includes(item.label));
        const checks = findNodes(initial, checkbox);
        assert.equal(checks.length, expected.size);
        const states = (nodes: RenderedNode[]) => findNodes(nodes, checkbox).map(checked);
        assert.ok(states(initial).includes("mixed"));
        assert.ok(states(initial).includes(false));
        const allowed = checks.filter((n) => checked(n) === true);
        assert.equal(allowed.length, 1);
        const before = new Set(actions(initial).map(label));
        press(allowed[0]!);
        const dirty = render();
        assert.ok(!states(dirty).includes(true));
        assert.equal(saved.length, 0);
        const pending = actions(dirty).filter((node) => !before.has(label(node)));
        assert.equal(pending.length, 2, "must expose distinct reset and apply actions");
        assert.ok(pending.every(label));
        return { pending, render, saved, states, initial, dirty };
      };
      const names = new Set(edit().pending.map(label));
      assert.equal(names.size, 2);
      for (const name of names) {
        const { pending, render, saved, states, initial, dirty } = edit();
        press(pending.find((node) => label(node) === name)!);
        const final = render();
        assert.equal(actions(final).some((node) => names.has(label(node))), false);
        if (saved.length === 0) {
          assert.deepEqual(states(final), states(initial));
          outcomes.add("reset");
        } else {
          assert.equal(saved.length, 1);
          assert.deepEqual(states(final), states(dirty));
          const committed = saved[0]!;
          assert.equal(countMobileDraftDiff(SAMPLE_RULES, committed), 1);
          assert.equal(committed[work!.uri]?.effect, "forbid");
          assert.deepEqual(committed[secret!.uri], SAMPLE_RULES[secret!.uri]);
          assert.equal(buildMobileCaslAbility(SAMPLE_TREE, committed).can("asset.view", caslSubject("Asset", {uri: work!.uri})), false);
          outcomes.add("apply");
        }
      }
      assert.deepEqual(outcomes, new Set(["reset", "apply"]));
    }
    host.reset();
  });
});
