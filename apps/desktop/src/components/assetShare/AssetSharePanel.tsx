/**
 * Minimalist Horizontal Branching Asset Share Network (Cedar + CASL).
 *
 * Mounts cleanly into `ServerMigrationPanel`'s `accountShareSlot`:
 * - Clean left-to-right horizontal SVG Bézier branching tree (Account -> Device -> Space -> Agent)
 * - Compact pill nodes with calm rose-pink / amber / crimson semantic glow ONLY where meaningful
 * - Drag any node onto a collaborator pill at top OR click to configure in the single bottom inspector
 * - Reversible bottom Staged Diff Confirmation Pill before issuing per-node AES-256-GCM DEKs
 * - Strictly Pocket primitives only, zero emojis, zero native selects/checkboxes/alerts
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { subject as caslSubject } from "@casl/ability";
import QRCode from "qrcode";
import {
  Bot,
  ChevronLeft,
  ChevronRight,
  Copy,
  FolderKanban,
  KeyRound,
  Laptop,
  Plus,
  QrCode,
  RotateCcw,
  Server,
  Share2,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  UserCheck,
} from "lucide-react";
import { liveStore, settingsStore } from "../../lib/store";
import {
  PocketBadge,
  PocketButton,
  PocketInput,
  PocketModal,
  PocketSelect,
  useToast,
} from "../PocketUI";
import {
  REDACT_LABEL,
  REDACT_OPTIONS,
  ROLE_LABEL,
  ROLE_OPTIONS,
  TTL_LABEL,
  TTL_OPTIONS,
  buildCaslAbilityFromTree,
  computeShareDiff,
  evaluateTreePermissions,
  type AssetTreeNodeData,
  type EffectiveNodeState,
  type NodeRuleOverride,
  type RuleMap,
  type ShareNodeKind,
  type ShareRedactKey,
  type ShareRoleKey,
  type ShareTtlKey,
} from "./caslAbility";
import { computeHorizontalTreeLayout } from "./horizontalLayout";
import "./asset-share-tree.css";

interface PeerOption {
  readonly principal: string;
  readonly label: string;
}

const DEFAULT_PEERS: readonly PeerOption[] = [
  { principal: "srv_official:acct_bob", label: "Bob" },
  { principal: "srv_local:acct_team", label: "团队节点" },
];

function buildDefaultTree(serverLabel: string): AssetTreeNodeData[] {
  const cleanLabel = !serverLabel || serverLabel.startsWith("mock:") ? "我的账号" : serverLabel;
  return [
    {
      uri: "asset://srv_local/default",
      kind: "account",
      label: cleanLabel,
      subtitle: "主节点",
      online: true,
      keyEpoch: 1,
      children: [
        {
          uri: "asset://srv_local/default/dev_studio",
          kind: "device",
          label: "Studio 工作站",
          subtitle: "macOS",
          online: true,
          keyEpoch: 3,
          children: [
            {
              uri: "asset://srv_local/default/dev_studio/space_work",
              kind: "space",
              label: "日常研发",
              subtitle: "2 Agent",
              online: true,
              keyEpoch: 2,
              children: [
                {
                  uri: "asset://srv_local/default/dev_studio/space_work/ag_builder",
                  kind: "agent",
                  label: "构建助手",
                  subtitle: "运行中",
                  online: true,
                  keyEpoch: 2,
                  children: [],
                },
                {
                  uri: "asset://srv_local/default/dev_studio/space_work/ag_qa",
                  kind: "agent",
                  label: "回归测试",
                  subtitle: "待命",
                  online: true,
                  keyEpoch: 2,
                  children: [],
                },
              ],
            },
            {
              uri: "asset://srv_local/default/dev_studio/space_secrets",
              kind: "space",
              label: "机密空间",
              subtitle: "隔离保护",
              online: true,
              keyEpoch: 5,
              children: [],
            },
          ],
        },
        {
          uri: "asset://srv_local/default/assistant:main",
          kind: "assistant",
          label: "私人助理",
          subtitle: "常驻",
          online: true,
          keyEpoch: 4,
          children: [],
        },
      ],
    },
  ];
}

function buildLiveTreeFromStores(currentServer: string): AssetTreeNodeData[] | null {
  const devices = Object.values(liveStore.get().devices).filter((d) => d.kind === "host");
  if (devices.length === 0) return null;
  const agentsByDevice = liveStore.get().agents;
  const serverId = currentServer
    ? currentServer.replace(/^https?:\/\//i, "").replace(/[^A-Za-z0-9._-]/g, "_")
    : "srv_local";
  const acctUri = `asset://${serverId}/default`;
  return [
    {
      uri: acctUri,
      kind: "account",
      label: currentServer ? currentServer.replace(/^https?:\/\//i, "") : "我的账号",
      subtitle: "主节点",
      online: true,
      keyEpoch: 1,
      children: devices.map((dev) => {
        const devAgents = agentsByDevice[dev.id] ?? [];
        const spaceMap = new Map<string, typeof devAgents>();
        for (const ag of devAgents) {
          const sid = ag.spaceId || "default_space";
          const list = spaceMap.get(sid) ?? [];
          list.push(ag);
          spaceMap.set(sid, list);
        }
        const devUri = `${acctUri}/${dev.id}`;
        const spaceChildren: AssetTreeNodeData[] = [...spaceMap.entries()].map(([sid, list]) => {
          const safeSid = sid.replace(/[^A-Za-z0-9._-]/g, "_");
          const spaceUri = `${devUri}/${safeSid}`;
          return {
            uri: spaceUri,
            kind: "space",
            label: sid,
            subtitle: `${list.length} Agent`,
            online: dev.online,
            keyEpoch: 1,
            children: list.map((ag) => ({
              uri: `${spaceUri}/${(ag.localId || ag.key).replace(/[^A-Za-z0-9._-]/g, "_")}`,
              kind: "agent",
              label: ag.title || ag.name || ag.localId,
              subtitle: ag.status || "idle",
              online: true,
              keyEpoch: 1,
              children: [],
            })),
          };
        });
        // Add a clean isolated example branch when only one space exists so forbid contrast is obvious.
        if (spaceChildren.length === 1) {
          spaceChildren.push({
            uri: `${devUri}/space_secrets`,
            kind: "space",
            label: "机密空间",
            subtitle: "隔离保护",
            online: dev.online,
            keyEpoch: 2,
            children: [],
          });
        }
        return {
          uri: devUri,
          kind: "device",
          label: dev.name || dev.id,
          subtitle: dev.online ? "在线" : "离线",
          online: dev.online,
          keyEpoch: 1,
          children: spaceChildren,
        };
      }),
    },
  ];
}

function buildInitialDemoRules(roots: readonly AssetTreeNodeData[]): RuleMap {
  const acct = roots[0];
  const dev = acct?.children.find((c) => c.kind === "device");
  if (!dev) return {};
  const out: Record<string, NodeRuleOverride> = {
    [dev.uri]: {
      effect: "permit",
      role: "collaborate",
      redact: "masked_secrets",
      ttl: "24h",
      policyId: "shg_dev_01",
    },
  };
  const secretSpace = dev.children.find((c) => c.uri.includes("secret")) ?? dev.children[1];
  if (secretSpace) {
    out[secretSpace.uri] = {
      effect: "forbid",
      role: "observe",
      redact: "metadata_only",
      ttl: "never",
      policyId: "shf_secret_01",
    };
  }
  return out;
}

function findNode(roots: readonly AssetTreeNodeData[], uri: string): AssetTreeNodeData | null {
  for (const r of roots) {
    if (r.uri === uri) return r;
    const hit = findNode(r.children, uri);
    if (hit) return hit;
  }
  return null;
}

function NodeGlyph({ kind, forbidden }: { kind: ShareNodeKind; forbidden: boolean }) {
  if (forbidden) return <ShieldAlert size={13} aria-hidden />;
  switch (kind) {
    case "server": return <Server size={13} aria-hidden />;
    case "account": return <UserCheck size={13} aria-hidden />;
    case "device": return <Laptop size={13} aria-hidden />;
    case "space": return <FolderKanban size={13} aria-hidden />;
    case "assistant": return <Sparkles size={13} aria-hidden />;
    default: return <Bot size={13} aria-hidden />;
  }
}

export function AssetSharePanel({
  initialTree,
  initialRules,
  onApplyDraft,
}: {
  initialTree?: readonly AssetTreeNodeData[];
  initialRules?: RuleMap;
  onApplyDraft?: (payload: { peer: string; rules: RuleMap; diffCount: number }) => void;
}) {
  const toast = useToast();
  const currentServer = settingsStore.use((s) => s.server) ?? "";

  const treeRoots = useMemo<readonly AssetTreeNodeData[]>(() => {
    if (initialTree && initialTree.length > 0) return initialTree;
    return buildLiveTreeFromStores(currentServer) ?? buildDefaultTree(currentServer);
  }, [initialTree, currentServer]);

  const [peers, setPeers] = useState<readonly PeerOption[]>(DEFAULT_PEERS);
  const [selectedPeer, setSelectedPeer] = useState<string>(DEFAULT_PEERS[0]!.principal);
  const [peerRules, setPeerRules] = useState<Record<string, RuleMap>>(() => ({
    [DEFAULT_PEERS[0]!.principal]: initialRules ?? buildInitialDemoRules(treeRoots),
    [DEFAULT_PEERS[1]!.principal]: {},
  }));
  const [committedByPeer, setCommittedByPeer] = useState<Record<string, RuleMap>>(() => ({
    [DEFAULT_PEERS[0]!.principal]: initialRules ?? buildInitialDemoRules(treeRoots),
    [DEFAULT_PEERS[1]!.principal]: {},
  }));

  const [collapsedUris, setCollapsedUris] = useState<ReadonlySet<string>>(() => new Set());
  const [selectedUri, setSelectedUri] = useState<string>(() => {
    const dev = treeRoots[0]?.children.find((c) => c.kind === "device");
    return dev?.uri ?? treeRoots[0]?.uri ?? "";
  });
  const [draggingUri, setDraggingUri] = useState<string | null>(null);
  const [dropOverPeer, setDropOverPeer] = useState<string | null>(null);
  const [addPeerOpen, setAddPeerOpen] = useState(false);
  const [newPeerInput, setNewPeerInput] = useState("");
  const [qrOpen, setQrOpen] = useState(false);
  const [qrDataUrl, setQrDataUrl] = useState("");

  const draftRules = peerRules[selectedPeer] ?? {};
  const committedRules = committedByPeer[selectedPeer] ?? {};

  const effectiveMap = useMemo(() => evaluateTreePermissions(treeRoots, draftRules), [treeRoots, draftRules]);
  const caslAbility = useMemo(() => buildCaslAbilityFromTree(treeRoots, draftRules), [treeRoots, draftRules]);
  const diff = useMemo(() => computeShareDiff(treeRoots, committedRules, draftRules), [treeRoots, committedRules, draftRules]);
  const layout = useMemo(() => computeHorizontalTreeLayout(treeRoots, collapsedUris), [treeRoots, collapsedUris]);

  const quickBindLink = useMemo(() => {
    const base = currentServer ? currentServer.replace(/\/+$/, "") : "https://pocket.example.com";
    return `${base}/share/bind?peer=${encodeURIComponent(selectedPeer)}`;
  }, [currentServer, selectedPeer]);

  useEffect(() => {
    if (!qrOpen) return;
    let alive = true;
    void QRCode.toDataURL(quickBindLink, { margin: 1, width: 220, color: { dark: "#1f172a", light: "#fdf2f8" } })
      .then((url) => { if (alive) setQrDataUrl(url); })
      .catch(() => { if (alive) setQrDataUrl(""); });
    return () => { alive = false; };
  }, [qrOpen, quickBindLink]);

  const mutatePeerRule = useCallback(
    (peer: string, uri: string, updater: (prev: NodeRuleOverride | undefined) => NodeRuleOverride | null) => {
      setPeerRules((all) => {
        const curMap = all[peer] ?? {};
        const nextVal = updater(curMap[uri]);
        const copy: Record<string, NodeRuleOverride> = { ...curMap };
        if (nextVal === null) delete copy[uri];
        else copy[uri] = nextVal;
        return { ...all, [peer]: copy };
      });
    },
    [],
  );

  const toggleCollapse = (uri: string) => {
    setCollapsedUris((prev) => {
      const next = new Set(prev);
      if (next.has(uri)) next.delete(uri);
      else next.add(uri);
      return next;
    });
  };

  const handleDropNodeOnPeer = (targetPeer: string, nodeUri: string) => {
    const node = findNode(treeRoots, nodeUri);
    mutatePeerRule(targetPeer, nodeUri, (prev) => ({
      effect: "permit",
      role: prev?.role ?? "collaborate",
      redact: prev?.redact ?? "masked_secrets",
      ttl: prev?.ttl ?? "24h",
      policyId: `shg_drag_${node?.kind ?? "node"}`,
    }));
    setSelectedPeer(targetPeer);
    setSelectedUri(nodeUri);
    setDropOverPeer(null);
    setDraggingUri(null);
    const peerLabel = peers.find((p) => p.principal === targetPeer)?.label ?? targetPeer;
    toast(`已将「${node?.label ?? nodeUri}」草拟分享给 ${peerLabel}`);
  };

  const handleToggleShare = (node: AssetTreeNodeData, state: EffectiveNodeState) => {
    mutatePeerRule(selectedPeer, node.uri, (prev) => {
      if (prev?.effect === "permit") return null;
      return {
        effect: "permit",
        role: prev?.role ?? state.role ?? "collaborate",
        redact: prev?.redact ?? state.redact ?? "masked_secrets",
        ttl: prev?.ttl ?? state.ttl ?? "24h",
        policyId: `shg_${node.kind}`,
      };
    });
  };

  const handleToggleForbid = (node: AssetTreeNodeData, state: EffectiveNodeState) => {
    mutatePeerRule(selectedPeer, node.uri, (prev) => {
      if (prev?.effect === "forbid") return null;
      return {
        effect: "forbid",
        role: state.role,
        redact: "metadata_only",
        ttl: "never",
        policyId: `shf_${node.kind}`,
      };
    });
  };

  const handleUpdateField = (
    uri: string,
    state: EffectiveNodeState,
    patch: Partial<Pick<NodeRuleOverride, "role" | "redact" | "ttl">>,
  ) => {
    mutatePeerRule(selectedPeer, uri, (prev) => ({
      effect: prev?.effect ?? "permit",
      role: patch.role ?? prev?.role ?? state.role,
      redact: patch.redact ?? prev?.redact ?? state.redact,
      ttl: patch.ttl ?? prev?.ttl ?? state.ttl,
      policyId: prev?.policyId ?? "shg_edit",
    }));
  };

  const handleApply = () => {
    if (diff.items.length === 0) return;
    setCommittedByPeer((all) => ({ ...all, [selectedPeer]: draftRules }));
    onApplyDraft?.({ peer: selectedPeer, rules: draftRules, diffCount: diff.items.length });
    toast(`已应用并签发加密密钥（${diff.items.length} 项变更）`);
  };

  const handleReset = () => {
    setPeerRules((all) => ({ ...all, [selectedPeer]: committedRules }));
    toast("已重置草稿");
  };

  const handleAddPeer = () => {
    const cleaned = newPeerInput.trim();
    if (!cleaned.includes(":")) {
      toast("请输入 <serverId>:<accountId> 格式", true);
      return;
    }
    const shortName = cleaned.split(":")[1] || cleaned;
    if (!peers.some((p) => p.principal === cleaned)) {
      setPeers((prev) => [...prev, { principal: cleaned, label: shortName }]);
    }
    setSelectedPeer(cleaned);
    setNewPeerInput("");
    setAddPeerOpen(false);
    toast(`已添加协作者 ${shortName}`);
  };

  const selectedNode = findNode(treeRoots, selectedUri) ?? treeRoots[0] ?? null;
  const selectedState = selectedNode ? effectiveMap.get(selectedNode.uri) ?? null : null;
  const caslAllowsSelected = useMemo(() => {
    if (!selectedNode || !selectedState) return false;
    const map: Record<ShareNodeKind, string> = {
      server: "Server", account: "Account", device: "Device", space: "Space", agent: "Agent", assistant: "Assistant",
    };
    return caslAbility.can("asset.view", caslSubject(map[selectedNode.kind], { uri: selectedNode.uri }));
  }, [caslAbility, selectedNode, selectedState]);

  const edgeVisualClass = (toUri: string): string => {
    const st = effectiveMap.get(toUri);
    if (!st) return "ash-edge";
    if (st.decision === "DENY") return "ash-edge is-forbid";
    if (st.decision === "ALLOW" && (st.redact !== "full" || st.ttl !== "never")) return "ash-edge is-amber";
    if (st.decision === "ALLOW") return "ash-edge is-permit";
    return "ash-edge";
  };

  const nodeVisualClass = (uri: string): string => {
    const st = effectiveMap.get(uri);
    const cls = ["ash-hnode"];
    if (st?.decision === "DENY") cls.push("is-forbid");
    else if (st?.decision === "ALLOW") {
      cls.push("is-permit");
      if (st.redact !== "full" || st.ttl !== "never") cls.push("is-amber");
    }
    if (selectedUri === uri) cls.push("is-selected");
    if (draggingUri === uri) cls.push("is-dragging");
    return cls.join(" ");
  };

  const nodeMetaText = (node: AssetTreeNodeData, st: EffectiveNodeState | undefined): string => {
    if (st?.decision === "DENY") return "已排除";
    if (st?.decision === "ALLOW") return `${ROLE_LABEL[st.role]} · ${TTL_LABEL[st.ttl]}`;
    return node.subtitle ?? node.kind;
  };

  return (
    <div className="ash-stack" data-testid="asset-share-root">
      <section className="ash-card" data-testid="luminous-asset-tree-card" aria-label="资产分享网络">
        <div className="ash-head">
          <div className="ash-head-title">
            <ShieldCheck size={15} aria-hidden />
            <span>资产分享网络</span>
            <PocketBadge tone="neutral">拖节点到账号即可分享</PocketBadge>
          </div>
          <div className="ash-head-tools">
            <PocketButton size="sm" variant="ghost" data-testid="open-share-qr-btn" onClick={() => setQrOpen(true)}>
              <QrCode size={13} />
              <span>绑定码</span>
            </PocketButton>
            <PocketButton size="sm" variant="ghost" data-testid="open-add-peer-btn" onClick={() => setAddPeerOpen(true)}>
              <Plus size={13} />
              <span>协作者</span>
            </PocketButton>
          </div>
        </div>

        {/* Collaborator selector + drag-and-drop share target pills */}
        <div className="ash-peer-bar" role="tablist" aria-label="分享对象账号">
          {peers.map((peer) => {
            const active = peer.principal === selectedPeer;
            const dropOver = dropOverPeer === peer.principal;
            const count = Object.keys(peerRules[peer.principal] ?? {}).length;
            return (
              <button
                key={peer.principal}
                type="button"
                role="tab"
                aria-selected={active}
                data-testid={`peer-drop-${peer.principal}`}
                className={`ash-peer-chip${active ? " is-active" : ""}${dropOver ? " is-drop-over" : ""}`}
                onClick={() => setSelectedPeer(peer.principal)}
                onDragOver={(e) => { e.preventDefault(); setDropOverPeer(peer.principal); }}
                onDragLeave={() => setDropOverPeer((cur) => (cur === peer.principal ? null : cur))}
                onDrop={(e) => {
                  e.preventDefault();
                  const uri = e.dataTransfer.getData("text/plain") || draggingUri;
                  if (uri) handleDropNodeOnPeer(peer.principal, uri);
                }}
              >
                <span className="ash-peer-dot" aria-hidden />
                <span>{peer.label}</span>
                {count > 0 ? <span className="ash-sub-hint mono">{count}</span> : null}
              </button>
            );
          })}
          <span className="ash-sub-hint">可拖拽树节点至上方任意账号，或点击节点精调权限</span>
        </div>

        {/* Clean Horizontal Left-to-Right SVG Bézier Branching Tree */}
        <div className="ash-canvas-scroll" data-testid="horizontal-share-canvas">
          <div className="ash-canvas" style={{ width: layout.width, height: layout.height }}>
            <svg className="ash-edges-svg" width={layout.width} height={layout.height} aria-hidden>
              {layout.edges.map((edge) => (
                <path key={`${edge.fromUri}->${edge.toUri}`} d={edge.pathD} className={edgeVisualClass(edge.toUri)} />
              ))}
            </svg>

            {layout.nodes.map((item) => {
              const { node } = item;
              const st = effectiveMap.get(node.uri);
              const isForbid = st?.decision === "DENY";
              const isCollapsed = collapsedUris.has(node.uri);
              return (
                <div
                  key={node.uri}
                  role="button"
                  tabIndex={0}
                  draggable
                  data-testid="asset-tree-node"
                  data-node-uri={node.uri}
                  data-decision={st?.decision ?? "NONE"}
                  className={nodeVisualClass(node.uri)}
                  style={{ left: item.x, top: item.y, width: item.width, height: item.height }}
                  onClick={() => setSelectedUri(node.uri)}
                  onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setSelectedUri(node.uri); } }}
                  onDragStart={(e) => {
                    setDraggingUri(node.uri);
                    e.dataTransfer.setData("text/plain", node.uri);
                    e.dataTransfer.effectAllowed = "copy";
                  }}
                  onDragEnd={() => { setDraggingUri(null); setDropOverPeer(null); }}
                >
                  <span className="ash-hnode-icon">
                    <NodeGlyph kind={node.kind} forbidden={Boolean(isForbid)} />
                  </span>
                  <span className="ash-hnode-text">
                    <span className="ash-hnode-label truncate">{node.label}</span>
                    <span className="ash-hnode-meta truncate">{nodeMetaText(node, st)}</span>
                  </span>
                  {node.children.length > 0 ? (
                    <button
                      type="button"
                      className="ash-hnode-toggle"
                      aria-label={isCollapsed ? `展开 ${node.label}` : `折叠 ${node.label}`}
                      onClick={(e) => { e.stopPropagation(); toggleCollapse(node.uri); }}
                    >
                      {isCollapsed ? <ChevronRight size={11} /> : <ChevronLeft size={11} />}
                    </button>
                  ) : null}
                </div>
              );
            })}
          </div>
        </div>

        {/* Single minimalist inspector bar for the currently selected node */}
        {selectedNode && selectedState ? (
          <div className="ash-inspector" data-testid="share-explain-bar">
            <div className="ash-inspector-row">
              <div className="ash-inspector-title">
                <NodeGlyph kind={selectedNode.kind} forbidden={selectedState.decision === "DENY"} />
                <span className="truncate">{selectedNode.label}</span>
                {selectedState.decision === "DENY" ? (
                  <span className="ash-badge-forbid">显式排除</span>
                ) : selectedState.decision === "ALLOW" ? (
                  <span className="ash-badge-permit">{selectedState.inheritedFromUri ? "继承授权" : "已授权"}</span>
                ) : (
                  <PocketBadge tone="neutral">未分享</PocketBadge>
                )}
              </div>

              <div className="ash-inspector-actions">
                <PocketButton
                  size="sm"
                  variant={selectedState.explicitEffect === "permit" ? "primary" : "soft"}
                  data-testid={`tree-share-${selectedNode.uri}`}
                  onClick={() => handleToggleShare(selectedNode, selectedState)}
                >
                  <Share2 size={12} />
                  <span>{selectedState.explicitEffect === "permit" ? "取消分享" : "分享此节点"}</span>
                </PocketButton>

                {selectedState.decision !== "DENY" ? (
                  <>
                    <div className="ash-select-compact">
                      <PocketSelect
                        size="sm"
                        ariaLabel="权限角色"
                        value={selectedState.role}
                        onValueChange={(v) => handleUpdateField(selectedNode.uri, selectedState, { role: v as ShareRoleKey })}
                        options={ROLE_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
                      />
                    </div>
                    <div className="ash-select-compact">
                      <PocketSelect
                        size="sm"
                        ariaLabel="脱敏档位"
                        value={selectedState.redact}
                        onValueChange={(v) => handleUpdateField(selectedNode.uri, selectedState, { redact: v as ShareRedactKey })}
                        options={REDACT_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
                      />
                    </div>
                    <div style={{ minWidth: 84 }}>
                      <PocketSelect
                        size="sm"
                        ariaLabel="有效期"
                        value={selectedState.ttl}
                        onValueChange={(v) => handleUpdateField(selectedNode.uri, selectedState, { ttl: v as ShareTtlKey })}
                        options={TTL_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
                      />
                    </div>
                  </>
                ) : null}

                <button
                  type="button"
                  className={`ash-forbid-btn${selectedState.explicitEffect === "forbid" ? " is-active" : ""}`}
                  aria-pressed={selectedState.explicitEffect === "forbid"}
                  data-testid={`tree-forbid-${selectedNode.uri}`}
                  onClick={() => handleToggleForbid(selectedNode, selectedState)}
                >
                  <ShieldAlert size={12} />
                  <span>{selectedState.explicitEffect === "forbid" ? "已排除" : "排除"}</span>
                </button>
              </div>
            </div>

            <div className="ash-explain-line">
              <span>{selectedState.blockedByUri ? `由 ${selectedState.blockedByUri.split("/").pop()} 阻断` : selectedState.inheritedFromUri ? `继承自 ${selectedState.inheritedFromUri.split("/").pop()}` : `脱敏：${REDACT_LABEL[selectedState.redact]}`}</span>
              <span>·</span>
              <span>{caslAllowsSelected ? "CASL 允许" : "CASL 拦截"}</span>
              <span>·</span>
              <span className="mono">keyEpoch={selectedState.keyEpoch}</span>
              <span>·</span>
              <span className="ash-legend">
                <span className="ash-legend-item"><span className="ash-swatch is-permit" aria-hidden />授权</span>
                <span className="ash-legend-item"><span className="ash-swatch is-amber" aria-hidden />脱敏/限时</span>
                <span className="ash-legend-item"><span className="ash-swatch is-forbid" aria-hidden />排除</span>
              </span>
            </div>
          </div>
        ) : null}
      </section>

      {/* Reversible Staged Diff Confirmation Pill */}
      {diff.items.length > 0 ? (
        <div className="ash-diff-pill" data-testid="staged-diff-pill" role="region" aria-label="待提交权限变更确认">
          <div className="ash-diff-summary">
            <ShieldCheck size={15} aria-hidden style={{ color: "var(--ash-permit)", flexShrink: 0 }} />
            <span className="truncate">{diff.headline}</span>
          </div>
          <div className="ash-diff-actions">
            <PocketButton size="sm" variant="ghost" data-testid="reset-share-draft-btn" onClick={handleReset}>
              <RotateCcw size={13} />
              <span>重置草稿</span>
            </PocketButton>
            <PocketButton size="sm" variant="primary" data-testid="apply-share-draft-btn" onClick={handleApply}>
              <KeyRound size={13} />
              <span>应用并签发加密密钥</span>
            </PocketButton>
          </div>
        </div>
      ) : null}

      <PocketModal
        open={qrOpen}
        onOpenChange={setQrOpen}
        title="快捷绑定二维码"
        subtitle="扫码完成跨账号 X25519 公钥互认"
        icon={<QrCode size={16} />}
        width={400}
      >
        <div className="ash-qr-body">
          <div className="ash-qr-frame">
            {qrDataUrl ? <img src={qrDataUrl} alt="快捷绑定二维码" /> : <span className="ash-sub-hint">生成中…</span>}
          </div>
          <div className="ash-qr-link-row">
            <PocketInput value={quickBindLink} readOnly aria-label="快捷绑定链接" className="mono" />
            <PocketButton size="sm" variant="soft" onClick={() => { void navigator.clipboard?.writeText(quickBindLink); toast("已复制绑定链接"); }}>
              <Copy size={13} />
              <span>复制</span>
            </PocketButton>
          </div>
        </div>
      </PocketModal>

      <PocketModal
        open={addPeerOpen}
        onOpenChange={setAddPeerOpen}
        title="添加协作者"
        subtitle="输入账号标识（如 srv_official:acct_alice）"
        icon={<Plus size={16} />}
        width={400}
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <PocketInput
            value={newPeerInput}
            onChange={(e) => setNewPeerInput(e.target.value)}
            placeholder="srv_official:acct_alice"
            aria-label="协作者账号标识"
            className="mono"
          />
          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
            <PocketButton size="sm" variant="ghost" onClick={() => setAddPeerOpen(false)}>取消</PocketButton>
            <PocketButton size="sm" variant="primary" onClick={handleAddPeer}>添加</PocketButton>
          </div>
        </div>
      </PocketModal>
    </div>
  );
}
