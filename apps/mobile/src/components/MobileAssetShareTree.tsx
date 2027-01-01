/**
 * Mobile / HarmonyOS parity Luminous Interactive Topology Permission Tree.
 *
 * Uses pure-JS `@casl/ability` (~6-8 KB, Hermes-safe, zero WASM!) to project effective
 * Cedar decisions into a single-column collapsible luminous tree with tri-state checkboxes,
 * explicit forbid shields, inline redaction/TTL badges, and a sticky reversible diff pill.
 * Zero emojis, zero native alert dialogs, full Light + Dark Palette tokens.
 */
import * as React from "react";
import { useMemo, useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { createMongoAbility, subject as caslSubject, type AnyMongoAbility, type RawRuleOf } from "@casl/ability";
import { usePalette } from "../theme/theme";
import { fonts, radius, space } from "../theme/tokens";

export type MobileShareNodeKind = "server" | "account" | "device" | "space" | "agent" | "assistant";
export type MobileShareRole = "observe" | "collaborate" | "operate";
export type MobileShareRedact = "metadata_only" | "summary_only" | "masked_secrets" | "full";
export type MobileShareTtl = "never" | "1h" | "24h" | "7d";
export type MobileTriState = "checked" | "unchecked" | "indeterminate";

export interface MobileAssetTreeNode {
  readonly uri: string;
  readonly kind: MobileShareNodeKind;
  readonly label: string;
  readonly subtitle?: string;
  readonly keyEpoch: number;
  readonly children: readonly MobileAssetTreeNode[];
}

export interface MobileNodeRule {
  readonly effect: "permit" | "forbid";
  readonly role: MobileShareRole;
  readonly redact: MobileShareRedact;
  readonly ttl: MobileShareTtl;
  readonly policyId: string;
}

export type MobileRuleMap = Readonly<Record<string, MobileNodeRule>>;

export interface MobileEffectiveNode {
  readonly uri: string;
  readonly decision: "ALLOW" | "DENY" | "NONE";
  readonly explicitEffect: "permit" | "forbid" | null;
  readonly inheritedFromUri: string | null;
  readonly blockedByUri: string | null;
  readonly role: MobileShareRole;
  readonly redact: MobileShareRedact;
  readonly ttl: MobileShareTtl;
  readonly checkState: MobileTriState;
  readonly keyEpoch: number;
}

const REDACT_LABELS: Readonly<Record<MobileShareRedact, string>> = {
  metadata_only: "仅元数据",
  summary_only: "仅摘要",
  masked_secrets: "隐藏密钥",
  full: "完整内容",
};

const ROLE_LABELS: Readonly<Record<MobileShareRole, string>> = {
  observe: "仅观察",
  collaborate: "可对话",
  operate: "可操作",
};

const REDACT_ORDER: readonly MobileShareRedact[] = ["metadata_only", "summary_only", "masked_secrets", "full"];
const TTL_ORDER: readonly MobileShareTtl[] = ["24h", "7d", "1h", "never"];

export function evaluateMobileTreePermissions(
  roots: readonly MobileAssetTreeNode[],
  rules: MobileRuleMap,
): Map<string, MobileEffectiveNode> {
  const out = new Map<string, MobileEffectiveNode>();

  const walk = (
    node: MobileAssetTreeNode,
    inheritedPermit: { uri: string; rule: MobileNodeRule } | null,
    inheritedForbid: { uri: string; rule: MobileNodeRule } | null,
  ): void => {
    const own = rules[node.uri] ?? null;
    const activeForbid = own?.effect === "forbid" ? { uri: node.uri, rule: own } : inheritedForbid;
    const activePermit = own?.effect === "permit" ? { uri: node.uri, rule: own } : inheritedPermit;

    let decision: "ALLOW" | "DENY" | "NONE" = "NONE";
    let role: MobileShareRole = own?.role ?? activePermit?.rule.role ?? "observe";
    let redact: MobileShareRedact = own?.redact ?? activePermit?.rule.redact ?? "masked_secrets";
    let ttl: MobileShareTtl = own?.ttl ?? activePermit?.rule.ttl ?? "24h";

    if (activeForbid) {
      decision = "DENY";
      redact = "metadata_only";
    } else if (activePermit) {
      decision = "ALLOW";
      role = activePermit.rule.role;
      redact = activePermit.rule.redact;
      ttl = activePermit.rule.ttl;
    }

    out.set(node.uri, {
      uri: node.uri,
      decision,
      explicitEffect: own?.effect ?? null,
      inheritedFromUri: decision === "ALLOW" && !own && activePermit ? activePermit.uri : null,
      blockedByUri: activeForbid?.uri ?? null,
      role,
      redact,
      ttl,
      checkState: decision === "ALLOW" ? "checked" : "unchecked",
      keyEpoch: node.keyEpoch,
    });
    for (const child of node.children) walk(child, activePermit, activeForbid);
  };

  for (const root of roots) walk(root, null, null);

  const settle = (node: MobileAssetTreeNode): MobileTriState => {
    const cur = out.get(node.uri)!;
    if (node.children.length === 0) return cur.checkState;
    const states = node.children.map((c) => settle(c));
    const allYes = states.every((s) => s === "checked") && cur.decision === "ALLOW";
    const allNo = states.every((s) => s === "unchecked") && cur.decision !== "ALLOW";
    const next: MobileTriState = allYes ? "checked" : allNo ? "unchecked" : "indeterminate";
    out.set(node.uri, { ...cur, checkState: next });
    return next;
  };

  for (const root of roots) settle(root);
  return out;
}

export function buildMobileCaslAbility(
  roots: readonly MobileAssetTreeNode[],
  rules: MobileRuleMap,
): AnyMongoAbility {
  const effective = evaluateMobileTreePermissions(roots, rules);
  const caslRules: Array<RawRuleOf<AnyMongoAbility>> = [];
  for (const [uri, state] of effective.entries()) {
    if (state.decision === "ALLOW") {
      caslRules.push({
        action: ["asset.view", "agent.observe"],
        subject: "Asset",
        conditions: { uri },
      });
    } else if (state.decision === "DENY") {
      caslRules.push({
        action: ["asset.view", "agent.observe", "agent.chat", "agent.operate"],
        subject: "Asset",
        conditions: { uri },
        inverted: true,
        reason: state.blockedByUri ? `forbid:${state.blockedByUri}` : "forbid",
      });
    }
  }
  return createMongoAbility(caslRules);
}

export function countMobileDraftDiff(committed: MobileRuleMap, draft: MobileRuleMap): number {
  const keys = new Set([...Object.keys(committed), ...Object.keys(draft)]);
  let diff = 0;
  for (const k of keys) {
    const a = committed[k];
    const b = draft[k];
    if (!a && !b) continue;
    if (!a || !b || a.effect !== b.effect || a.role !== b.role || a.redact !== b.redact || a.ttl !== b.ttl) {
      diff += 1;
    }
  }
  return diff;
}

const DEFAULT_MOBILE_TREE: readonly MobileAssetTreeNode[] = [
  {
    uri: "asset://srv_local",
    kind: "server",
    label: "自建中继服务器",
    subtitle: "srv_local",
    keyEpoch: 1,
    children: [
      {
        uri: "asset://srv_local/default/dev_studio",
        kind: "device",
        label: "Studio 工作站",
        subtitle: "在线",
        keyEpoch: 3,
        children: [
          { uri: "asset://srv_local/default/dev_studio/space_work", kind: "space", label: "日常研发空间", keyEpoch: 2, children: [] },
          { uri: "asset://srv_local/default/dev_studio/space_secrets", kind: "space", label: "机密密钥空间", keyEpoch: 5, children: [] },
        ],
      },
    ],
  },
];

const DEFAULT_MOBILE_RULES: MobileRuleMap = {
  "asset://srv_local/default/dev_studio": {
    effect: "permit",
    role: "collaborate",
    redact: "masked_secrets",
    ttl: "24h",
    policyId: "shg_dev_studio_01",
  },
  "asset://srv_local/default/dev_studio/space_secrets": {
    effect: "forbid",
    role: "observe",
    redact: "metadata_only",
    ttl: "never",
    policyId: "shf_secrets_deny_01",
  },
};

function nodeIconName(kind: MobileShareNodeKind, forbidden: boolean): React.ComponentProps<typeof Ionicons>["name"] {
  if (forbidden) return "shield-outline";
  switch (kind) {
    case "server": return "server-outline";
    case "account": return "person-outline";
    case "device": return "laptop-outline";
    case "space": return "folder-outline";
    case "assistant": return "sparkles-outline";
    default: return "hardware-chip-outline";
  }
}

export function MobileAssetShareTree({
  tree = DEFAULT_MOBILE_TREE,
  initialRules = DEFAULT_MOBILE_RULES,
  onApply,
}: {
  readonly tree?: readonly MobileAssetTreeNode[];
  readonly initialRules?: MobileRuleMap;
  readonly onApply?: (rules: MobileRuleMap) => void;
}) {
  const p = usePalette();
  const [committed, setCommitted] = useState<MobileRuleMap>(initialRules);
  const [draft, setDraft] = useState<MobileRuleMap>(initialRules);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [explainUri, setExplainUri] = useState<string>("asset://srv_local/default/dev_studio/space_secrets");

  const effective = useMemo(() => evaluateMobileTreePermissions(tree, draft), [tree, draft]);
  const caslAbility = useMemo(() => buildMobileCaslAbility(tree, draft), [tree, draft]);
  const diffCount = useMemo(() => countMobileDraftDiff(committed, draft), [committed, draft]);

  const togglePermit = (node: MobileAssetTreeNode, state: MobileEffectiveNode) => {
    setDraft((prev) => {
      const next: Record<string, MobileNodeRule> = { ...prev };
      const cur = prev[node.uri];
      if (cur?.effect === "permit") delete next[node.uri];
      else if (state.decision === "ALLOW" && !cur) {
        next[node.uri] = { effect: "forbid", role: state.role, redact: "metadata_only", ttl: "never", policyId: `shf_${node.kind}` };
      } else {
        next[node.uri] = { effect: "permit", role: cur?.role ?? "collaborate", redact: cur?.redact ?? "masked_secrets", ttl: cur?.ttl ?? "24h", policyId: `shg_${node.kind}` };
      }
      return next;
    });
    setExplainUri(node.uri);
  };

  const toggleForbid = (node: MobileAssetTreeNode, state: MobileEffectiveNode) => {
    setDraft((prev) => {
      const next: Record<string, MobileNodeRule> = { ...prev };
      if (prev[node.uri]?.effect === "forbid") delete next[node.uri];
      else next[node.uri] = { effect: "forbid", role: state.role, redact: "metadata_only", ttl: "never", policyId: `shf_${node.kind}` };
      return next;
    });
    setExplainUri(node.uri);
  };

  const cycleRedact = (node: MobileAssetTreeNode, state: MobileEffectiveNode) => {
    const idx = REDACT_ORDER.indexOf(state.redact);
    const nextRedact = REDACT_ORDER[(idx + 1) % REDACT_ORDER.length]!;
    setDraft((prev) => ({
      ...prev,
      [node.uri]: { effect: prev[node.uri]?.effect ?? "permit", role: prev[node.uri]?.role ?? state.role, redact: nextRedact, ttl: prev[node.uri]?.ttl ?? state.ttl, policyId: prev[node.uri]?.policyId ?? "shg_edit" },
    }));
    setExplainUri(node.uri);
  };

  const cycleTtl = (node: MobileAssetTreeNode, state: MobileEffectiveNode) => {
    const idx = TTL_ORDER.indexOf(state.ttl);
    const nextTtl = TTL_ORDER[(idx + 1) % TTL_ORDER.length]!;
    setDraft((prev) => ({
      ...prev,
      [node.uri]: { effect: prev[node.uri]?.effect ?? "permit", role: prev[node.uri]?.role ?? state.role, redact: prev[node.uri]?.redact ?? state.redact, ttl: nextTtl, policyId: prev[node.uri]?.policyId ?? "shg_edit" },
    }));
    setExplainUri(node.uri);
  };

  const renderNode = (node: MobileAssetTreeNode, depth: number) => {
    const state = effective.get(node.uri);
    if (!state) return null;
    const isForbid = state.decision === "DENY";
    const isPermit = state.decision === "ALLOW";
    const isOpen = expanded[node.uri] ?? true;
    const borderColor = isForbid ? p.error : isPermit ? p.primary : p.divider;
    const cardBg = isForbid ? p.errorContainer : p.surface2;

    return (
      <View key={node.uri} style={{ marginLeft: depth * 14, marginBottom: space.xs }}>
        <Pressable
          onPress={() => setExplainUri(node.uri)}
          style={[
            styles.row,
            { backgroundColor: cardBg, borderColor, borderStyle: isPermit && state.redact !== "full" && !isForbid ? "dashed" : "solid" },
          ]}
        >
          <View style={styles.rowTop}>
            {node.children.length > 0 ? (
              <Pressable onPress={() => setExpanded((prev) => ({ ...prev, [node.uri]: !isOpen }))} hitSlop={8}>
                <Ionicons name={isOpen ? "chevron-down" : "chevron-forward"} size={16} color={p.muted} />
              </Pressable>
            ) : null}

            <Pressable
              accessibilityRole="checkbox"
              accessibilityState={{ checked: state.checkState === "checked" ? true : state.checkState === "indeterminate" ? "mixed" : false }}
              onPress={() => togglePermit(node, state)}
              style={[
                styles.checkbox,
                {
                  borderColor: isForbid ? p.error : state.checkState !== "unchecked" ? p.primary : p.divider,
                  backgroundColor: isForbid ? p.error : state.checkState !== "unchecked" ? p.primary : p.surface,
                },
              ]}
            >
              {state.checkState === "checked" ? <Ionicons name="checkmark" size={12} color={p.onPrimary} /> : null}
              {state.checkState === "indeterminate" ? <Ionicons name="remove" size={12} color={p.onPrimary} /> : null}
            </Pressable>

            <Ionicons name={nodeIconName(node.kind, isForbid)} size={16} color={isForbid ? p.error : p.accentText} />

            <View style={{ flex: 1, minWidth: 0 }}>
              <Text numberOfLines={1} style={[styles.label, { color: p.ink }]}>{node.label}</Text>
              <Text numberOfLines={1} style={[styles.sub, { color: p.muted }]}>
                {isForbid ? "显式排除（forbid 恒胜）" : isPermit ? `${ROLE_LABELS[state.role]} · ${REDACT_LABELS[state.redact]}` : node.subtitle ?? node.uri}
              </Text>
            </View>

            <Pressable
              accessibilityRole="button"
              accessibilityState={{ selected: state.explicitEffect === "forbid" }}
              onPress={() => toggleForbid(node, state)}
              style={[
                styles.forbidBtn,
                { borderColor: state.explicitEffect === "forbid" ? p.error : p.divider, backgroundColor: state.explicitEffect === "forbid" ? p.errorContainer : p.surface },
              ]}
            >
              <Ionicons name="ban-outline" size={13} color={state.explicitEffect === "forbid" ? p.error : p.muted} />
              <Text style={[styles.chipText, { color: state.explicitEffect === "forbid" ? p.error : p.muted }]}>
                {state.explicitEffect === "forbid" ? "已排除" : "排除"}
              </Text>
            </Pressable>
          </View>

          {!isForbid ? (
            <View style={styles.chipRow}>
              <Pressable onPress={() => cycleRedact(node, state)} style={[styles.chip, { backgroundColor: p.surface, borderColor: p.divider }]}>
                <Text style={[styles.chipText, { color: p.ink }]}>脱敏: {REDACT_LABELS[state.redact]}</Text>
              </Pressable>
              <Pressable onPress={() => cycleTtl(node, state)} style={[styles.chip, { backgroundColor: p.surface, borderColor: p.divider }]}>
                <Text style={[styles.chipText, { color: p.ink }]}>TTL: {state.ttl === "never" ? "长期" : state.ttl}</Text>
              </Pressable>
            </View>
          ) : null}
        </Pressable>

        {node.children.length > 0 && isOpen ? node.children.map((c) => renderNode(c, depth + 1)) : null}
      </View>
    );
  };

  const explainNode = effective.get(explainUri);
  const caslAllows = explainNode ? caslAbility.can("asset.view", caslSubject("Asset", { uri: explainNode.uri })) : false;

  return (
    <View style={[styles.container, { backgroundColor: p.page }]}>
      <ScrollView contentContainerStyle={styles.scroll}>
        <View style={[styles.card, { backgroundColor: p.surface, borderColor: p.divider }]}>
          <Text style={[styles.title, { color: p.ink }]}>树形资产加密分享</Text>
          <Text style={[styles.sub, { color: p.muted }]}>
            每节点独立 AES-256-GCM 密钥，排除子节点永不下发密钥；移动端使用纯 JS CASL 投影。
          </Text>
          <View style={{ marginTop: space.sm }}>
            {tree.map((root) => renderNode(root, 0))}
          </View>

          {explainNode ? (
            <View style={[styles.explain, { backgroundColor: p.surface2, borderColor: p.accentBorder }]}>
              <Text style={[styles.label, { color: p.ink }]}>
                因果溯源 · {explainNode.decision} ({caslAllows ? "CASL 可见" : "CASL 隐藏"})
              </Text>
              <Text style={[styles.sub, { color: p.muted }]}>
                来源: {explainNode.inheritedFromUri ?? "自身"} · 阻断: {explainNode.blockedByUri ?? "无"} · keyEpoch={explainNode.keyEpoch}
              </Text>
            </View>
          ) : null}
        </View>
      </ScrollView>

      {diffCount > 0 ? (
        <View style={[styles.diffPill, { backgroundColor: p.surface, borderColor: p.primary }]}>
          <Text style={[styles.label, { color: p.ink, flex: 1 }]} numberOfLines={1}>
            待提交变更 {diffCount} 项
          </Text>
          <Pressable onPress={() => setDraft(committed)} style={[styles.pillBtn, { borderColor: p.divider, borderWidth: 1 }]}>
            <Text style={[styles.chipText, { color: p.muted }]}>重置草稿</Text>
          </Pressable>
          <Pressable
            onPress={() => {
              setCommitted(draft);
              onApply?.(draft);
            }}
            style={[styles.pillBtn, { backgroundColor: p.primary }]}
          >
            <Text style={[styles.chipText, { color: p.onPrimary }]}>应用并签发加密密钥</Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  scroll: { padding: space.md, paddingBottom: 88 },
  card: { borderRadius: radius.card, borderWidth: 1, padding: space.md },
  title: { fontFamily: fonts.bodyBold, fontSize: 15, marginBottom: 4 },
  label: { fontFamily: fonts.bodySemi, fontSize: 13 },
  sub: { fontFamily: fonts.body, fontSize: 11.5 },
  row: { borderRadius: radius.md, borderWidth: 1.5, padding: space.sm, gap: 6 },
  rowTop: { flexDirection: "row", alignItems: "center", gap: 8 },
  checkbox: { width: 18, height: 18, borderRadius: 5, borderWidth: 1.5, alignItems: "center", justifyContent: "center" },
  forbidBtn: { flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 8, paddingVertical: 5, borderRadius: radius.sm, borderWidth: 1 },
  chipRow: { flexDirection: "row", alignItems: "center", gap: 8, paddingLeft: 26 },
  chip: { paddingHorizontal: 8, paddingVertical: 4, borderRadius: radius.pill, borderWidth: 1 },
  chipText: { fontFamily: fonts.bodySemi, fontSize: 11 },
  explain: { marginTop: space.sm, borderRadius: radius.md, borderWidth: 1, padding: space.sm, gap: 3 },
  diffPill: {
    position: "absolute",
    left: space.md,
    right: space.md,
    bottom: space.md,
    borderRadius: radius.md,
    borderWidth: 1.5,
    paddingHorizontal: space.md,
    paddingVertical: space.sm,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  pillBtn: { paddingHorizontal: 10, paddingVertical: 7, borderRadius: radius.sm },
});
