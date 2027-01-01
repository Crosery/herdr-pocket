/**
 * Isomorphic CASL projection & tri-state diff engine for the Luminous Asset Share Tree.
 *
 * Uses `@casl/ability` (MIT, ~6-8KB) to mirror Cedar effective decisions on the client.
 * Remember: UI CASL rules are projection-only; real enforcement & redaction run in `hostd`.
 */
import { createMongoAbility, type AnyMongoAbility, type RawRuleOf } from "@casl/ability";

export type ShareNodeKind = "server" | "account" | "device" | "space" | "agent" | "assistant";
export type ShareRoleKey = "observe" | "collaborate" | "operate";
export type ShareRedactKey = "metadata_only" | "summary_only" | "masked_secrets" | "full";
export type ShareTtlKey = "never" | "1h" | "24h" | "7d";
export type TriCheckState = "checked" | "unchecked" | "indeterminate";

export interface AssetTreeNodeData {
  readonly uri: string;
  readonly kind: ShareNodeKind;
  readonly label: string;
  readonly subtitle?: string;
  readonly online?: boolean;
  readonly keyEpoch: number;
  readonly children: readonly AssetTreeNodeData[];
}

export interface NodeRuleOverride {
  readonly effect: "permit" | "forbid";
  readonly role: ShareRoleKey;
  readonly redact: ShareRedactKey;
  readonly ttl: ShareTtlKey;
  readonly policyId: string;
}

export type RuleMap = Readonly<Record<string, NodeRuleOverride>>;

export interface EffectiveNodeState {
  readonly uri: string;
  readonly decision: "ALLOW" | "DENY" | "NONE";
  readonly explicitEffect: "permit" | "forbid" | null;
  readonly inheritedFromUri: string | null;
  readonly blockedByUri: string | null;
  readonly matchedPolicyId: string | null;
  readonly role: ShareRoleKey;
  readonly redact: ShareRedactKey;
  readonly ttl: ShareTtlKey;
  readonly keyEpoch: number;
  readonly checkState: TriCheckState;
  readonly allowedFields: readonly string[];
  readonly deniedFields: readonly string[];
}

export interface ShareDraftDiffItem {
  readonly uri: string;
  readonly label: string;
  readonly changeKind: "add_permit" | "remove_permit" | "add_forbid" | "remove_forbid" | "update_rule";
  readonly role: ShareRoleKey;
  readonly redact: ShareRedactKey;
  readonly ttl: ShareTtlKey;
}

export const ROLE_OPTIONS: readonly { value: ShareRoleKey; label: string }[] = [
  { value: "observe", label: "仅观察" },
  { value: "collaborate", label: "可对话协作" },
  { value: "operate", label: "可操作控制" },
];

export const REDACT_OPTIONS: readonly { value: ShareRedactKey; label: string }[] = [
  { value: "metadata_only", label: "仅元数据" },
  { value: "summary_only", label: "仅摘要" },
  { value: "masked_secrets", label: "隐藏密钥" },
  { value: "full", label: "完整内容" },
];

export const TTL_OPTIONS: readonly { value: ShareTtlKey; label: string }[] = [
  { value: "never", label: "长期有效" },
  { value: "1h", label: "1 小时" },
  { value: "24h", label: "24 小时" },
  { value: "7d", label: "7 天" },
];

const REDACT_RANK: Readonly<Record<ShareRedactKey, number>> = {
  metadata_only: 0,
  summary_only: 1,
  masked_secrets: 2,
  full: 3,
};

export const REDACT_LABEL: Readonly<Record<ShareRedactKey, string>> = {
  metadata_only: "仅元数据",
  summary_only: "仅摘要",
  masked_secrets: "隐藏密钥",
  full: "完整内容",
};

export const ROLE_LABEL: Readonly<Record<ShareRoleKey, string>> = {
  observe: "仅观察",
  collaborate: "可对话",
  operate: "可操作",
};

export const TTL_LABEL: Readonly<Record<ShareTtlKey, string>> = {
  never: "长期",
  "1h": "1h",
  "24h": "24h",
  "7d": "7d",
};

export const REDACT_FIELDS: Readonly<Record<ShareRedactKey, { allowed: readonly string[]; denied: readonly string[] }>> = {
  metadata_only: {
    allowed: ["id", "name", "status", "online"],
    denied: ["summary", "messages", "terminalRaw", "cwd", "env", "apiKeys", "tokens", "fileContents"],
  },
  summary_only: {
    allowed: ["id", "name", "status", "online", "summary", "lastEvent"],
    denied: ["messages", "terminalRaw", "cwd", "env", "apiKeys", "tokens", "fileContents"],
  },
  masked_secrets: {
    allowed: ["id", "name", "status", "online", "summary", "messages", "terminalRaw", "fileContents"],
    denied: ["env", "apiKeys", "tokens", "privateKeys"],
  },
  full: {
    allowed: ["id", "name", "status", "online", "summary", "messages", "terminalRaw", "cwd", "fileContents"],
    denied: [],
  },
};

function stricterRedact(a: ShareRedactKey, b: ShareRedactKey): ShareRedactKey {
  return REDACT_RANK[a] <= REDACT_RANK[b] ? a : b;
}

function collectNodeMap(root: AssetTreeNodeData, out = new Map<string, AssetTreeNodeData>()): Map<string, AssetTreeNodeData> {
  out.set(root.uri, root);
  for (const child of root.children) collectNodeMap(child, out);
  return out;
}

function collectAllLeafAndSubtreeUris(node: AssetTreeNodeData): string[] {
  const list: string[] = [node.uri];
  for (const child of node.children) list.push(...collectAllLeafAndSubtreeUris(child));
  return list;
}

/**
 * Evaluates effective permissions across the 5-tier tree using exact Cedar semantics:
 * any ancestor or self `forbid` mathematically overrides every `permit`.
 */
export function evaluateTreePermissions(
  roots: readonly AssetTreeNodeData[],
  rules: RuleMap,
): Map<string, EffectiveNodeState> {
  const result = new Map<string, EffectiveNodeState>();

  const walk = (
    node: AssetTreeNodeData,
    inheritedPermit: { uri: string; rule: NodeRuleOverride } | null,
    inheritedForbid: { uri: string; rule: NodeRuleOverride } | null,
  ): void => {
    const own = rules[node.uri] ?? null;
    const activeForbid =
      own?.effect === "forbid"
        ? { uri: node.uri, rule: own }
        : inheritedForbid;
    const activePermit =
      own?.effect === "permit"
        ? inheritedPermit
          ? {
              uri: node.uri,
              rule: {
                ...own,
                redact: stricterRedact(inheritedPermit.rule.redact, own.redact),
              },
            }
          : { uri: node.uri, rule: own }
        : inheritedPermit;

    let decision: "ALLOW" | "DENY" | "NONE" = "NONE";
    let matchedPolicyId: string | null = null;
    let role: ShareRoleKey = own?.role ?? activePermit?.rule.role ?? "observe";
    let redact: ShareRedactKey = own?.redact ?? activePermit?.rule.redact ?? "masked_secrets";
    let ttl: ShareTtlKey = own?.ttl ?? activePermit?.rule.ttl ?? "24h";

    if (activeForbid) {
      decision = "DENY";
      matchedPolicyId = activeForbid.rule.policyId;
      redact = "metadata_only";
    } else if (activePermit) {
      decision = "ALLOW";
      matchedPolicyId = activePermit.rule.policyId;
      role = activePermit.rule.role;
      redact = activePermit.rule.redact;
      ttl = activePermit.rule.ttl;
    }

    const fields = REDACT_FIELDS[redact];
    result.set(node.uri, {
      uri: node.uri,
      decision,
      explicitEffect: own?.effect ?? null,
      inheritedFromUri: decision === "ALLOW" && !own && activePermit ? activePermit.uri : activePermit && own?.effect === "permit" ? null : activePermit?.uri ?? null,
      blockedByUri: activeForbid?.uri ?? null,
      matchedPolicyId,
      role,
      redact,
      ttl,
      keyEpoch: node.keyEpoch,
      checkState: decision === "ALLOW" ? "checked" : "unchecked",
      allowedFields: decision === "ALLOW" ? fields.allowed : [],
      deniedFields: decision === "ALLOW" ? fields.denied : fields.allowed.concat(fields.denied),
    });

    for (const child of node.children) walk(child, activePermit, activeForbid);
  };

  for (const root of roots) walk(root, null, null);

  // Second pass: compute true tri-state checkState bottom-up.
  const computeCheckState = (node: AssetTreeNodeData): TriCheckState => {
    const cur = result.get(node.uri)!;
    if (node.children.length === 0) {
      const leafState: TriCheckState = cur.decision === "ALLOW" ? "checked" : "unchecked";
      result.set(node.uri, { ...cur, checkState: leafState });
      return leafState;
    }
    const childStates = node.children.map((c) => computeCheckState(c));
    const allChecked = childStates.every((s) => s === "checked") && cur.decision === "ALLOW";
    const noneChecked = childStates.every((s) => s === "unchecked") && cur.decision !== "ALLOW";
    const state: TriCheckState = allChecked ? "checked" : noneChecked ? "unchecked" : "indeterminate";
    result.set(node.uri, { ...cur, checkState: state });
    return state;
  };

  for (const root of roots) computeCheckState(root);
  return result;
}

/** Compiles effective tree decisions into a real `@casl/ability` instance. */
export function buildCaslAbilityFromTree(
  roots: readonly AssetTreeNodeData[],
  rules: RuleMap,
): AnyMongoAbility {
  const effective = evaluateTreePermissions(roots, rules);
  const caslRules: Array<RawRuleOf<AnyMongoAbility>> = [];
  const allNodes = new Map<string, AssetTreeNodeData>();
  for (const r of roots) collectNodeMap(r, allNodes);

  for (const [uri, state] of effective.entries()) {
    const node = allNodes.get(uri);
    if (!node) continue;
    const subject =
      node.kind === "server"
        ? "Server"
        : node.kind === "account"
          ? "Account"
          : node.kind === "device"
            ? "Device"
            : node.kind === "space"
              ? "Space"
              : node.kind === "assistant"
                ? "Assistant"
                : "Agent";
    const actions =
      state.role === "operate"
        ? ["asset.view", "agent.observe", "agent.chat", "agent.operate"]
        : state.role === "collaborate"
          ? ["asset.view", "agent.observe", "agent.chat"]
          : ["asset.view", "agent.observe"];
    if (state.decision === "ALLOW") {
      caslRules.push({
        action: actions,
        subject,
        fields: [...state.allowedFields],
        conditions: { uri },
        reason: state.matchedPolicyId ?? "permit",
      });
      if (state.deniedFields.length > 0) {
        caslRules.push({
          action: actions,
          subject,
          fields: [...state.deniedFields],
          conditions: { uri },
          inverted: true,
          reason: `redaction:${state.redact}`,
        });
      }
    } else if (state.decision === "DENY") {
      caslRules.push({
        action: ["asset.view", "agent.observe", "agent.chat", "agent.operate"],
        subject,
        conditions: { uri },
        inverted: true,
        reason: state.blockedByUri ? `forbid:${state.blockedByUri}` : "forbid",
      });
    }
  }

  return createMongoAbility(caslRules);
}

/** Computes a plain-language staged diff between committed rules and draft rules. */
export function computeShareDiff(
  roots: readonly AssetTreeNodeData[],
  committed: RuleMap,
  draft: RuleMap,
): { readonly items: readonly ShareDraftDiffItem[]; readonly headline: string } {
  const nodeMap = new Map<string, AssetTreeNodeData>();
  for (const r of roots) collectNodeMap(r, nodeMap);
  const allUris = new Set([...Object.keys(committed), ...Object.keys(draft)]);
  const items: ShareDraftDiffItem[] = [];

  for (const uri of allUris) {
    const prev = committed[uri] ?? null;
    const next = draft[uri] ?? null;
    const label = nodeMap.get(uri)?.label ?? uri.split("/").pop() ?? uri;
    if (!prev && next) {
      items.push({
        uri,
        label,
        changeKind: next.effect === "forbid" ? "add_forbid" : "add_permit",
        role: next.role,
        redact: next.redact,
        ttl: next.ttl,
      });
    } else if (prev && !next) {
      items.push({
        uri,
        label,
        changeKind: prev.effect === "forbid" ? "remove_forbid" : "remove_permit",
        role: prev.role,
        redact: prev.redact,
        ttl: prev.ttl,
      });
    } else if (
      prev &&
      next &&
      (prev.effect !== next.effect || prev.role !== next.role || prev.redact !== next.redact || prev.ttl !== next.ttl)
    ) {
      items.push({
        uri,
        label,
        changeKind: next.effect !== prev.effect ? (next.effect === "forbid" ? "add_forbid" : "add_permit") : "update_rule",
        role: next.role,
        redact: next.redact,
        ttl: next.ttl,
      });
    }
  }

  if (items.length === 0) {
    return { items: [], headline: "暂无待提交变更" };
  }
  const addPermits = items.filter((i) => i.changeKind === "add_permit").length;
  const addForbids = items.filter((i) => i.changeKind === "add_forbid").length;
  const removed = items.filter((i) => i.changeKind === "remove_permit" || i.changeKind === "remove_forbid").length;
  const updated = items.filter((i) => i.changeKind === "update_rule").length;
  const parts: string[] = [];
  if (addPermits > 0) parts.push(`+${addPermits} 项授权`);
  if (addForbids > 0) parts.push(`排除 ${addForbids} 项`);
  if (updated > 0) parts.push(`调整 ${updated} 项`);
  if (removed > 0) parts.push(`移除 ${removed} 项`);
  return { items, headline: `将变更 ${items.length} 项：${parts.join(" · ")}` };
}

/** Counts descendant URIs affected when toggling a node's tri-state checkbox. */
export function countSubtreeNodes(node: AssetTreeNodeData): number {
  return collectAllLeafAndSubtreeUris(node).length;
}
