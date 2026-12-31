/**
 * Mobile Space Binding Picker, clickable Linked-Space Chips, and inline Space Editor Card
 * for collaboration assistants — full parity with Desktop `CollabBotSpacePicker`.
 * Lists real workspaces across paired hosts for 1-tap bind/unbind with zero manual path typing.
 */
import { memo, useMemo, useState } from "react";
import { Pressable, StyleSheet, TextInput, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import {
  COLLAB_BOT_SPACE_LIMITS,
  collabBotLinkedSpaceKey,
  isSameCollabBotLinkedSpace,
  normalizeLinkedSpacePath,
  resolveBotLinkedSpaces,
  sameCollabBotLinkedSpaces,
  type Agent,
  type CollabBotLinkedSpace,
  type Device,
  type ProjectBotRecord,
  type SpaceInfo,
} from "@herdr-pocket/protocol";
import { agentSpace } from "../lib/format";
import * as mobileProjectBotClient from "../lib/mobileProjectBotClient";
import { useLive } from "../lib/store";
import { fonts, type Palette } from "../theme/tokens";

/** Builds the settings patch for jumping to a linked space on Mobile, aligning conflicting `hostFilter`. */
export function buildMobileLinkedSpaceSettingsPatch(
  space: Pick<CollabBotLinkedSpace, "deviceId" | "spaceName">,
  currentHostFilter: string | null | undefined,
): { activeSpaceScope: { space: string; deviceId: string }; hostFilter?: string | null } {
  const deviceId = space.deviceId.trim();
  const patch: { activeSpaceScope: { space: string; deviceId: string }; hostFilter?: string | null } = {
    activeSpaceScope: { space: space.spaceName, deviceId },
  };
  if (currentHostFilter && deviceId && currentHostFilter !== deviceId) {
    patch.hostFilter = deviceId;
  }
  return patch;
}

export interface MobileSpaceOption {
  key: string;
  space: CollabBotLinkedSpace;
  deviceName: string;
  deviceOnline: boolean;
  sessionCount: number;
  detached?: boolean;
}

export interface MobileSpacePickerColors {
  ink: string;
  muted: string;
  surface: string;
  surfaceSoft: string;
  divider: string;
  accent: string;
  accentSoft: string;
  onAccent: string;
  error: string;
}

function resolvePickerColors(
  palette?: Palette,
  skin?: {
    ink: string;
    muted: string;
    screen: string;
    surfaceSoft: string;
    line: string;
    online: string;
    onlineSoft: string;
    bubbleOwner?: string;
    bubbleOwnerInk?: string;
  },
): MobileSpacePickerColors {
  if (palette) {
    return {
      ink: palette.ink,
      muted: palette.muted,
      surface: palette.surface,
      surfaceSoft: palette.surface2,
      divider: palette.divider,
      accent: palette.accentText,
      accentSoft: palette.accentContainer,
      onAccent: palette.onPrimary,
      error: palette.error,
    };
  }
  return {
    ink: skin?.ink ?? "#1F2328",
    muted: skin?.muted ?? "#636B76",
    surface: skin?.screen ?? "#FFFFFF",
    surfaceSoft: skin?.surfaceSoft ?? "#F4F5F7",
    divider: skin?.line ?? "#D8DCE2",
    accent: skin?.online ?? "#E11D48",
    accentSoft: skin?.onlineSoft ?? "#FFE4EA",
    onAccent: skin?.bubbleOwnerInk ?? "#FFFFFF",
    error: "#DC2626",
  };
}

function agentSpaceName(agent: Agent): string {
  const fromName = typeof agent.spaceName === "string" ? agent.spaceName.trim() : "";
  if (fromName) return fromName;
  return agentSpace(agent) ?? "";
}

/**
 * Pure helper deriving selectable workspaces across paired hosts from `spaces.list` cache,
 * live host agents, and already-linked spaces (so offline spaces remain visible & unbindable).
 */
export function collectMobileAvailableSpaces(
  devices: Readonly<Record<string, Device>>,
  agentsByDevice: Readonly<Record<string, readonly Agent[]>>,
  spacesByDevice: Readonly<Record<string, readonly SpaceInfo[]>> = {},
  currentLinked: readonly CollabBotLinkedSpace[] = [],
): MobileSpaceOption[] {
  const out: MobileSpaceOption[] = [];
  const hosts = Object.values(devices)
    .filter((d) => d.kind === "host")
    .sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name));

  const addOrMerge = (opt: MobileSpaceOption) => {
    const idx = out.findIndex((existing) => isSameCollabBotLinkedSpace(existing.space, opt.space));
    if (idx >= 0) {
      const prev = out[idx]!;
      out[idx] = {
        ...prev,
        space: {
          deviceId: prev.space.deviceId,
          spaceName: prev.space.spaceName || opt.space.spaceName,
          ...(prev.space.spaceId || opt.space.spaceId ? { spaceId: prev.space.spaceId || opt.space.spaceId } : {}),
          ...(prev.space.spaceKey || opt.space.spaceKey ? { spaceKey: prev.space.spaceKey || opt.space.spaceKey } : {}),
          ...(prev.space.cwd || opt.space.cwd ? { cwd: prev.space.cwd || opt.space.cwd } : {}),
        },
        sessionCount: Math.max(prev.sessionCount, opt.sessionCount),
        detached: prev.detached && opt.detached,
      };
      return;
    }
    out.push(opt);
  };

  for (const host of hosts) {
    const hostAgents = (agentsByDevice[host.id] ?? []).filter((a) => !a.isShell && !a.dormant && !a.exitedToShell);
    for (const sp of spacesByDevice[host.id] ?? []) {
      const spaceName = (sp.name || "").trim();
      const spaceId = (sp.id || "").trim() || undefined;
      const cwd = (sp.folder || "").trim() || undefined;
      if (!spaceName && !spaceId) continue;
      const resolvedName = spaceName || spaceId!;
      const matchedCount = hostAgents.filter(
        (a) =>
          (spaceId && a.spaceId === spaceId) ||
          agentSpaceName(a) === resolvedName ||
          (cwd && a.cwd && normalizeLinkedSpacePath(a.cwd) === normalizeLinkedSpacePath(cwd)),
      ).length;
      const linked: CollabBotLinkedSpace = {
        deviceId: host.id,
        spaceName: resolvedName,
        ...(spaceId ? { spaceId } : {}),
        spaceKey: `${host.id}::${spaceId || resolvedName}`,
        ...(cwd ? { cwd } : {}),
      };
      addOrMerge({
        key: collabBotLinkedSpaceKey(linked),
        space: linked,
        deviceName: host.name || host.id,
        deviceOnline: host.online,
        sessionCount: Math.max(matchedCount, typeof sp.terminals === "number" ? sp.terminals : 0),
      });
    }

    for (const agent of hostAgents) {
      const spName = agentSpaceName(agent);
      if (!spName) continue;
      const cwd = (agent.cwd || "").trim() || undefined;
      const spaceId = typeof agent.spaceId === "string" && agent.spaceId.trim() ? agent.spaceId.trim() : undefined;
      const linked: CollabBotLinkedSpace = {
        deviceId: host.id,
        spaceName: spName,
        ...(spaceId ? { spaceId } : {}),
        spaceKey: `${host.id}::${spaceId || spName}`,
        ...(cwd ? { cwd } : {}),
      };
      const sameCount = hostAgents.filter((a) => agentSpaceName(a) === spName).length;
      addOrMerge({
        key: collabBotLinkedSpaceKey(linked),
        space: linked,
        deviceName: host.name || host.id,
        deviceOnline: host.online,
        sessionCount: sameCount,
      });
    }
  }

  for (const linked of currentLinked) {
    const dev = devices[linked.deviceId];
    addOrMerge({
      key: collabBotLinkedSpaceKey(linked),
      space: linked,
      deviceName: dev?.name || linked.deviceId,
      deviceOnline: Boolean(dev?.online),
      sessionCount: 0,
      detached: !dev || !dev.online,
    });
  }

  return out;
}

export interface MobileCollabBotSpacePickerProps {
  value: readonly CollabBotLinkedSpace[];
  onChange: (next: CollabBotLinkedSpace[]) => void;
  palette?: Palette;
  skin?: Parameters<typeof resolvePickerColors>[1];
  spacesByDevice?: Readonly<Record<string, readonly SpaceInfo[]>>;
  disabled?: boolean;
  compact?: boolean;
  testIDPrefix?: string;
}

export const MobileCollabBotSpacePicker = memo(function MobileCollabBotSpacePicker({
  value,
  onChange,
  palette,
  skin,
  spacesByDevice,
  disabled = false,
  compact = false,
  testIDPrefix = "mobile-collab-space-picker",
}: MobileCollabBotSpacePickerProps) {
  type LiveSlice = ReturnType<typeof useLive.getState>;
  const liveRef = useLive as unknown as (<T>(sel: (s: LiveSlice) => T) => T) | { getState?: () => LiveSlice };
  const devices = typeof liveRef === "function" ? liveRef((s) => s.devices) : liveRef?.getState?.()?.devices;
  const agentsByDevice = typeof liveRef === "function" ? liveRef((s) => s.agents) : liveRef?.getState?.()?.agents;
  const [query, setQuery] = useState("");
  const c = useMemo(() => resolvePickerColors(palette, skin), [palette, skin]);

  const options = useMemo(
    () => collectMobileAvailableSpaces(devices ?? {}, agentsByDevice ?? {}, spacesByDevice, value),
    [devices, agentsByDevice, spacesByDevice, value],
  );
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return options;
    return options.filter((opt) =>
      opt.space.spaceName.toLowerCase().includes(q) ||
      opt.deviceName.toLowerCase().includes(q) ||
      (opt.space.cwd?.toLowerCase().includes(q) ?? false),
    );
  }, [options, query]);

  const atLimit = value.length >= COLLAB_BOT_SPACE_LIMITS.maxLinkedSpaces;

  const toggle = (target: CollabBotLinkedSpace) => {
    if (disabled) return;
    const exists = value.some((item) => isSameCollabBotLinkedSpace(item, target));
    if (exists) {
      onChange(value.filter((item) => !isSameCollabBotLinkedSpace(item, target)));
      return;
    }
    if (atLimit) return;
    onChange([...value, target]);
  };

  return (
    <View testID={testIDPrefix} style={styles.pickerRoot}>
      <View style={styles.pickerHeader}>
        <View style={styles.pickerTitleRow}>
          <MaterialCommunityIcons name="folder-outline" size={14} color={c.accent} />
          <Text style={[styles.pickerTitle, { color: c.ink }]}>关联空间（可选）</Text>
        </View>
        <Text style={[styles.pickerCount, { color: c.muted }]}>
          已选 {value.length}/{COLLAB_BOT_SPACE_LIMITS.maxLinkedSpaces}
        </Text>
      </View>

      {value.length > 0 ? (
        <View testID={`${testIDPrefix}-selected`} style={styles.chipWrap}>
          {value.map((sp) => (
            <View
              key={collabBotLinkedSpaceKey(sp)}
              testID={`${testIDPrefix}-tag-${sp.spaceId ?? sp.spaceName}`}
              style={[styles.selectedTag, { backgroundColor: c.accentSoft, borderColor: c.accent }]}
            >
              <MaterialCommunityIcons name="folder-outline" size={12} color={c.accent} />
              <Text numberOfLines={1} style={[styles.selectedTagText, { color: c.accent }]}>{sp.spaceName}</Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`取消关联 ${sp.spaceName}`}
                disabled={disabled}
                hitSlop={6}
                onPress={() => toggle(sp)}
              >
                <MaterialCommunityIcons name="close" size={13} color={c.accent} />
              </Pressable>
            </View>
          ))}
        </View>
      ) : null}

      {options.length > 3 || query ? (
        <TextInput
          testID={`${testIDPrefix}-search`}
          value={query}
          editable={!disabled}
          onChangeText={setQuery}
          placeholder="搜索工作空间或设备…"
          placeholderTextColor={c.muted}
          accessibilityLabel="搜索工作空间"
          style={[styles.searchInput, { backgroundColor: c.surfaceSoft, color: c.ink, borderColor: c.divider }]}
        />
      ) : null}

      {options.length === 0 ? (
        <Text testID={`${testIDPrefix}-empty`} style={[styles.emptyText, { color: c.muted, borderColor: c.divider }]}>
          暂无在线空间。连接电脑并打开工作空间后即可在此勾选关联，不关联也能直接对话。
        </Text>
      ) : filtered.length === 0 ? (
        <Text style={[styles.emptyText, { color: c.muted, borderColor: c.divider }]}>
          没有匹配「{query.trim()}」的工作空间。
        </Text>
      ) : (
        <View style={[styles.listWrap, compact && styles.listWrapCompact]}>
          {filtered.map((opt) => {
            const selected = value.some((item) => isSameCollabBotLinkedSpace(item, opt.space));
            const rowDisabled = disabled || (!selected && atLimit);
            return (
              <Pressable
                key={opt.key}
                testID={`${testIDPrefix}-option-${opt.space.spaceId ?? opt.space.spaceName}`}
                accessibilityRole="checkbox"
                accessibilityLabel={`${selected ? "取消关联" : "关联"}空间 ${opt.space.spaceName}`}
                accessibilityState={{ checked: selected, disabled: rowDisabled }}
                disabled={rowDisabled}
                onPress={() => toggle(opt.space)}
                style={({ pressed }) => [
                  styles.optionRow,
                  {
                    backgroundColor: selected ? c.accentSoft : pressed ? c.surfaceSoft : c.surface,
                    borderColor: selected ? c.accent : c.divider,
                    opacity: rowDisabled ? 0.5 : 1,
                  },
                ]}
              >
                <MaterialCommunityIcons
                  name={selected ? "checkbox-marked" : "checkbox-blank-outline"}
                  size={19}
                  color={selected ? c.accent : c.muted}
                />
                <View style={styles.optionMeta}>
                  <Text numberOfLines={1} style={[styles.optionName, { color: c.ink }]}>{opt.space.spaceName}</Text>
                  <Text numberOfLines={1} style={[styles.optionSub, { color: c.muted }]}>
                    {opt.deviceName} · {opt.deviceOnline ? "在线" : "离线"}
                    {opt.sessionCount > 0 ? ` · ${opt.sessionCount} 会话` : ""}
                  </Text>
                </View>
              </Pressable>
            );
          })}
        </View>
      )}
    </View>
  );
});

export interface MobileCollabBotLinkedSpaceChipsProps {
  spaces: readonly CollabBotLinkedSpace[];
  palette: Palette;
  onPressSpace?: (space: CollabBotLinkedSpace) => void;
  compact?: boolean;
}

export const MobileCollabBotLinkedSpaceChips = memo(function MobileCollabBotLinkedSpaceChips({
  spaces,
  palette: p,
  onPressSpace,
  compact = false,
}: MobileCollabBotLinkedSpaceChipsProps) {
  if (!spaces.length) return null;
  return (
    <View testID="mobile-collab-linked-space-chips" style={[styles.chipWrap, compact && { gap: 4 }]}>
      {spaces.slice(0, 4).map((sp) => (
        <Pressable
          key={collabBotLinkedSpaceKey(sp)}
          testID={`mobile-collab-space-chip-${sp.spaceId ?? sp.spaceName}`}
          accessibilityRole="button"
          accessibilityLabel={`进入关联空间 ${sp.spaceName}`}
          onPress={() => onPressSpace?.(sp)}
          style={({ pressed }) => [
            styles.spaceChip,
            {
              backgroundColor: pressed ? p.accentContainer : p.surface,
              borderColor: pressed ? p.accentBorder : p.divider,
            },
          ]}
        >
          <MaterialCommunityIcons name="folder-outline" size={12} color={p.accentText} />
          <Text numberOfLines={1} style={[styles.spaceChipText, { color: p.ink }]}>{sp.spaceName}</Text>
          <MaterialCommunityIcons name="arrow-top-right" size={11} color={p.muted} />
        </Pressable>
      ))}
      {spaces.length > 4 ? (
        <View style={[styles.spaceChip, { backgroundColor: p.surface2, borderColor: p.divider }]}>
          <Text style={[styles.spaceChipText, { color: p.muted }]}>+{spaces.length - 4}</Text>
        </View>
      ) : null}
    </View>
  );
});

export const MobileCollabBotSpaceEditorCard = memo(function MobileCollabBotSpaceEditorCard({
  bot,
  palette: p,
  onSaved,
  onCancel,
}: {
  bot: ProjectBotRecord;
  palette: Palette;
  onSaved?: () => void;
  onCancel?: () => void;
}) {
  const initial = useMemo(() => resolveBotLinkedSpaces(bot), [bot]);
  const [draft, setDraft] = useState<CollabBotLinkedSpace[]>(initial);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dirty = !sameCollabBotLinkedSpaces(initial, draft);

  const handleSave = async () => {
    if (saving || !dirty) return;
    setSaving(true);
    setError(null);
    try {
      await mobileProjectBotClient.updateMobileProjectBot(bot.projectId, { linkedSpaces: draft });
      onSaved?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存关联空间失败");
    } finally {
      setSaving(false);
    }
  };

  return (
    <View testID={`mobile-collab-space-editor-${bot.projectId}`} style={[styles.editorCard, { backgroundColor: p.surface, borderColor: p.divider }]}>
      <MobileCollabBotSpacePicker
        compact
        palette={p}
        value={draft}
        onChange={setDraft}
        disabled={saving}
        testIDPrefix={`mobile-bot-spaces-${bot.projectId}`}
      />
      {error ? <Text style={{ fontSize: 11.5, color: p.error }}>{error}</Text> : null}
      <View style={styles.editorActions}>
        {onCancel ? (
          <Pressable
            accessibilityRole="button"
            disabled={saving}
            onPress={onCancel}
            style={[styles.editorBtn, { borderColor: p.divider, backgroundColor: p.surface2 }]}
          >
            <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: p.muted }}>取消</Text>
          </Pressable>
        ) : null}
        <Pressable
          testID={`mobile-collab-space-save-${bot.projectId}`}
          accessibilityRole="button"
          disabled={saving || !dirty}
          onPress={() => void handleSave()}
          style={[styles.editorBtn, { backgroundColor: dirty ? p.primary : p.surface3, borderColor: dirty ? p.primary : p.divider, opacity: saving ? 0.6 : 1 }]}
        >
          <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12, color: dirty ? p.onPrimary : p.muted }}>
            {saving ? "保存中…" : "保存关联"}
          </Text>
        </Pressable>
      </View>
    </View>
  );
});

const PILL_RADIUS = 999;

const styles = StyleSheet.create({
  pickerRoot: { gap: 8 },
  pickerHeader: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
  pickerTitleRow: { flexDirection: "row", alignItems: "center", gap: 5 },
  pickerTitle: { fontFamily: fonts?.bodySemi, fontSize: 12.5 },
  pickerCount: { fontSize: 11.5 },
  chipWrap: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  selectedTag: { flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 8, paddingVertical: 4, borderRadius: PILL_RADIUS, borderWidth: 1, maxWidth: "100%" },
  selectedTagText: { fontFamily: fonts?.bodySemi, fontSize: 11.5, maxWidth: 140 },
  searchInput: { paddingHorizontal: 10, paddingVertical: 7, fontSize: 13, borderRadius: 10, borderWidth: 1, minHeight: 38 },
  emptyText: { fontSize: 12, lineHeight: 17, padding: 10, borderRadius: 10, borderWidth: StyleSheet.hairlineWidth },
  listWrap: { gap: 6 },
  listWrapCompact: { gap: 5 },
  optionRow: { flexDirection: "row", alignItems: "center", gap: 9, paddingHorizontal: 10, paddingVertical: 8, minHeight: 44, borderRadius: 11, borderWidth: 1 },
  optionMeta: { flex: 1, minWidth: 0, gap: 1 },
  optionName: { fontFamily: fonts?.bodySemi, fontSize: 13 },
  optionSub: { fontSize: 11 },
  spaceChip: { flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 8, paddingVertical: 3, borderRadius: PILL_RADIUS, borderWidth: StyleSheet.hairlineWidth, maxWidth: 170 },
  spaceChipText: { fontFamily: fonts?.bodySemi, fontSize: 11, flexShrink: 1 },
  editorCard: { padding: 10, borderRadius: 12, borderWidth: StyleSheet.hairlineWidth, gap: 8 },
  editorActions: { flexDirection: "row", justifyContent: "flex-end", gap: 8 },
  editorBtn: { paddingHorizontal: 12, paddingVertical: 6, borderRadius: 9, borderWidth: 1, minHeight: 34, alignItems: "center", justifyContent: "center" },
});
