import { useEffect, useMemo, useState } from "react";
import { Pressable, ScrollView, StyleSheet, View } from "react-native";
import { IconButton, Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { ASSISTANT_MEMORY_LIMITS, type AssistantMemoryNode, type VoiceCatalogResponse } from "@herdr-pocket/protocol";
import {
  changeConfig, createMemory, deleteMemory, loadConfig, loadMemories, loadPrompts, loadVoices,
  updateMemory, useAssistantConfig, useConfigWatch,
} from "../../lib/assistantConfig";
import { phoneEngineChoices, phoneVoiceChoice, type EngineChoice, type EnginePatch } from "../../lib/phoneAssistantEngine";
import { useMobileAcpCatalog } from "../../lib/useMobileAcpCatalog";
import { useLive, useSettings } from "../../lib/store";
import { usePalette } from "../../theme/theme";
import { fonts, radius, space } from "../../theme/tokens";
import { triggerCommitHaptic, useReducedMotionFlag } from "../../theme/pocketMotion";
import { PocketButton, PocketInput, PocketSegmented } from "../pocket";
import { MobileFeishuBotCard } from "../MobileFeishuBotCard";
import { Toggle } from "../rows";
import { PhoneIdentityFields, ProfileInput, SaveNote, usePhoneProfile, type PhoneProfile } from "./PhoneIdentityFields";
import type { ProfileBodyProps } from "./PhoneProfileSections";

type More = ProfileBodyProps["open"];
type Selection = { mode: "create" } | { mode: "edit" | "delete"; node: AssistantMemoryNode };

function Memories({ profile, open }: { profile: PhoneProfile; open: More }) {
  const p = usePalette();
  useConfigWatch("memories");
  const memories = useAssistantConfig(s => s.memories);
  const loadError = useAssistantConfig(s => s.memoriesError);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [fact, setFact] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const preview = useMemo(() =>
    [...(memories ?? [])].sort((a, b) => Number(b.pinned) - Number(a.pinned)).slice(0, 3), [memories]);

  function select(next: Selection | null) {
    setError("");
    setFact(next?.mode === "edit" ? next.node.fact : "");
    setSelection(next);
  }
  const save = async () => {
    if (!selection || busy) return;
    setBusy(true);
    setError("");
    try {
      if (selection.mode === "create") {
        await createMemory({ fact: fact.trim(), authority: "owner", pinned: true, category: "偏好" });
      } else {
        const latest = useAssistantConfig.getState().memories?.find(n => n.id === selection.node.id);
        if (!latest || latest.fact !== selection.node.fact) throw new Error("这条记忆刚刚有变动，请重新打开");
        if (selection.mode === "edit") await updateMemory(selection.node.id, { fact: fact.trim() });
        else await deleteMemory(selection.node.id);
      }
      triggerCommitHaptic(profile.reduced);
      select(null);
    } catch (e) {
      setError((e as Error).message || "没有保存，请重试");
    } finally { setBusy(false); }
  };

  return (
    <View style={{ gap: space.sm }}>
      <ProfileInput profile={profile} field="address" />
      <ProfileInput profile={profile} field="habits" />
      <SaveNote profile={profile} />
      <View style={styles.line}>
        <Text variant="labelLarge" style={{ color: p.ink }}>关键记忆</Text>
        <PocketButton variant="soft" size="sm" icon="plus" disabled={!!selection || !memories} onPress={() => select({ mode: "create" })}>
          添加记忆
        </PocketButton>
      </View>
      {selection ? (
        <>
          {selection.mode === "delete" ? (
            <Text style={{ color: p.ink }}>删除这条记忆？{"\n"}{selection.node.fact}</Text>
          ) : (
            <PocketInput
              accessibilityLabel="记忆内容" value={fact} maxLength={ASSISTANT_MEMORY_LIMITS.maxFactChars} onChangeText={setFact}
              placeholder="例如：每次周报附上任务链接" editable={!busy} multiline style={{ minHeight: 78 }}
            />
          )}
          {error ? <Text style={{ color: p.error }}>{error}</Text> : null}
          <View style={styles.line}>
            <PocketButton variant="ghost" onPress={() => select(null)} disabled={busy}>取消</PocketButton>
            <PocketButton
              variant={selection.mode === "delete" ? "danger" : "primary"}
              disabled={busy || (selection.mode !== "delete" && !fact.trim())} onPress={() => void save()}
            >
              {selection.mode === "delete" ? "确认删除" : "保存记忆"}
            </PocketButton>
          </View>
        </>
      ) : loadError ? (
        <PocketButton size="sm" variant="soft" onPress={() => void loadMemories()}>重试加载记忆</PocketButton>
      ) : !memories || !memories.length ? (
        <Text style={{ color: p.muted }}>{memories ? "还没有记忆" : "正在读取记忆…"}</Text>
      ) : preview.map(node => (
        <View key={node.id} style={[styles.line, { borderTopWidth: StyleSheet.hairlineWidth, borderColor: p.divider }]}>
          <Text style={{ flex: 1, color: p.ink }} numberOfLines={2}>{node.fact}</Text>
          <IconButton style={styles.action} icon="pencil-outline" accessibilityLabel="编辑记忆"
            size={19} iconColor={p.muted} onPress={() => select({ mode: "edit", node })} />
          <IconButton style={styles.action} icon="trash-can-outline" accessibilityLabel="删除记忆"
            size={19} iconColor={p.muted} onPress={() => select({ mode: "delete", node })} />
        </View>
      ))}
      <PocketButton size="sm" variant="ghost" onPress={() => open("memories")}>全部记忆与关联</PocketButton>
    </View>
  );
}

/** Pair short selectors; the options still open at full sheet width, so even
 * long model names and offline device labels are readable on a small phone. */
function EnginePickers({ items, busy, save }: {
  items: EngineChoice[]; busy: boolean; save: (patch: EnginePatch) => void;
}) {
  const p = usePalette();
  const [selected, setSelected] = useState<EngineChoice["key"] | null>(null);
  const pairs: EngineChoice[][] = [];
  for (let i = 0; i < items.length; i += 2) pairs.push(items.slice(i, i + 2));
  return pairs.map(pair => {
    const expanded = pair.find(item => item.key === selected);
    return (
      <View key={pair[0]!.key}>
        <View style={styles.line}>
          {pair.map(item => {
            const value = item.options.find(o => o.value === item.value)?.label ?? "请选择";
            return (
              <Pressable key={item.key} accessibilityRole="button" accessibilityLabel={item.label}
                accessibilityValue={{ text: value }} accessibilityState={{ expanded: item === expanded }}
                disabled={busy} onPress={() => setSelected(item === expanded ? null : item.key)} style={styles.field}>
                <View style={{ flex: 1, gap: 2 }}>
                  <Text variant="bodySmall" style={{ color: p.muted }}>{item.label}</Text>
                  <Text numberOfLines={1} style={{ fontFamily: fonts.bodySemi, color: p.ink }}>{value}</Text>
                </View>
                <MaterialCommunityIcons name={item === expanded ? "chevron-up" : "chevron-down"} size={18} color={p.muted} />
              </Pressable>
            );
          })}
        </View>
        {expanded ? (
          <ScrollView nestedScrollEnabled style={[styles.options, { backgroundColor: p.surface2 }]} keyboardShouldPersistTaps="handled">
            {expanded.options.map(option => (
              <Pressable
                key={option.value} accessibilityRole="radio" accessibilityState={{ checked: option.value === expanded.value }}
                accessibilityLabel={option.label} disabled={busy} style={[styles.line, { paddingHorizontal: space.md }]}
                onPress={() => {
                  setSelected(null);
                  if (option.value !== expanded.value) save(expanded.change(option.value));
                }}
              >
                <Text numberOfLines={2} style={{ flex: 1, color: p.ink }}>{option.label}</Text>
                {option.value === expanded.value ? <MaterialCommunityIcons name="check" size={18} color={p.accentText} /> : null}
              </Pressable>
            ))}
          </ScrollView>
        ) : null}
      </View>
    );
  });
}

function Engine({ open }: { open: More }) {
  const p = usePalette();
  const reduced = useReducedMotionFlag();
  useConfigWatch("config");
  const cfg = useAssistantConfig(s => s.config);
  const loadError = useAssistantConfig(s => s.configError);
  const devices = useLive(s => s.devices);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [catalog, setCatalog] = useState<VoiceCatalogResponse | null>(null);
  const provider = cfg?.voice.provider;
  useEffect(() => {
    let mounted = true;
    if (provider) void loadVoices(provider).then(v => { if (mounted && v.provider === provider) setCatalog(v); });
    return () => { mounted = false; };
  }, [provider]);

  const { acpHarnesses, acpLiveModels, scanningAcp } = useMobileAcpCatalog({
    enabled: cfg?.executionMode === "acp", activeDeviceId: cfg?.acp?.deviceId, activeHarness: cfg?.acp?.harness ?? "",
  });
  if (!cfg) return loadError ? (
    <PocketButton onPress={() => void loadConfig()}>重试读取模型</PocketButton>
  ) : <Text style={{ color: p.muted }}>正在读取模型…</Text>;

  const hosts = Object.values(devices).filter(d => d.kind === "host");
  const [source, ...choices] = phoneEngineChoices(cfg, hosts, acpHarnesses, acpLiveModels);
  if (!source) return null;
  const save = (patch: EnginePatch) => {
    if (busy) return;
    setBusy(true);
    setError("");
    void changeConfig(patch).then(() => triggerCommitHaptic(reduced))
      .catch(e => setError((e as Error).message)).finally(() => setBusy(false));
  };
  const voice = phoneVoiceChoice(cfg.voice, catalog && catalog.provider === provider ? catalog.voices : []);
  if (voice) choices.push(voice);
  return (
    <View testID="core-engine-controls">
      <PocketSegmented value={source.value} segments={source.options} onChange={id => { if (id !== source.value) save(source.change(id)); }} />
      <EnginePickers key={source.value} items={choices} busy={busy} save={save} />
      {source.value === "acp" && (scanningAcp || !acpHarnesses.some(h => h.available)) ? (
        <Text variant="bodySmall" style={{ color: p.muted }}>{scanningAcp ? "正在读取设备引擎…" : "暂无可用引擎，请检查电脑连接"}</Text>
      ) : null}
      <View style={styles.line}>
        <PocketButton size="sm" variant="ghost" grow onPress={() => open("models")}>管理模型</PocketButton>
        <PocketButton size="sm" variant="ghost" grow onPress={() => open("voice")}>语音服务</PocketButton>
      </View>
      <View style={styles.line}>
        <Text style={{ color: p.ink, flex: 1 }}>自动切换备用模型</Text>
        <Toggle value={cfg.autoFailover !== false} disabled={busy} label="自动切换备用模型" onChange={autoFailover => save({ autoFailover })} />
      </View>
      {error ? <Text style={{ color: p.error }} accessibilityLiveRegion="polite">{error}</Text> : null}
    </View>
  );
}

function Fields({ subject, open }: ProfileBodyProps) {
  const profile = usePhoneProfile();
  const p = usePalette();
  const diy = useSettings(s => s.liveAvatarDiyEnabled);
  if (subject === "memory") return <Memories profile={profile} open={open} />;
  if (subject === "identity") return (
    <View style={{ gap: space.sm }}>
      <PhoneIdentityFields profile={profile} />
      <MobileFeishuBotCard
        targetKind="main"
        assistantName={profile.values.name || "小羊"}
        assistantDesc={profile.values.style}
        onAssistantNameSynced={name => profile.edit("name", name)}
      />
      {diy ? <PocketButton size="sm" variant="ghost" onPress={() => open("portrait")}>动态形象工坊</PocketButton> : null}
    </View>
  );
  return (
    <View style={{ gap: space.sm }}>
      {profile.prompts?.length ? profile.prompts.map(prompt => (
        <Pressable
          key={prompt.id} accessibilityRole="button" accessibilityLabel={prompt.title} style={styles.line}
          onPress={() => open("prompts", prompt.id)}
        >
          <Text numberOfLines={1} style={{ color: p.ink, flex: 1 }}>{prompt.title}</Text>
          {prompt.edited ? <Text variant="bodySmall" style={{ color: p.muted }}>已修改</Text> : null}
          <MaterialCommunityIcons name="chevron-right" size={20} color={p.muted} />
        </Pressable>
      )) : <PocketButton variant="soft" onPress={() => void loadPrompts()}>重新读取原文</PocketButton>}
    </View>
  );
}

export function PhoneProfileEditor(props: ProfileBodyProps) {
  return props.subject === "model" ? <Engine open={props.open} /> : <Fields {...props} />;
}

const styles = StyleSheet.create({
  line: { minHeight: 44, flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm },
  field: { flex: 1, minHeight: 50, flexDirection: "row", alignItems: "center", gap: space.xs },
  action: { width: 44, height: 44, margin: 0 },
  // Five touch rows keep the parent sheet reachable even for long catalogs.
  options: { maxHeight: 5 * 44, borderRadius: radius.md },
});
