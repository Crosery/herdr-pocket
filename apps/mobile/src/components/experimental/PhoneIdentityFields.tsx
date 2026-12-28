import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { Text } from "react-native-paper";
import * as Haptics from "expo-haptics";
import { pushGlobalAppearanceSettings } from "../../lib/assistant";
import {
  changeConfig, loadConfig, loadPrompts, resetPrompt, savePrompt, useAssistantConfig, useConfigWatch,
} from "../../lib/assistantConfig";
import { useSettings } from "../../lib/store";
import { MOBILE_COMPANION_CHARACTERS, resolveMobileCompanionCharacter } from "../../lib/mobileCompanion";
import {
  createProfileDraft, PROFILE_NAME_LIMIT, profileSaveLabel, readPreferences,
  type ProfileDraft, type ProfileField,
} from "../../lib/phoneAssistantProfile";
import { useReducedMotionFlag } from "../../theme/pocketMotion";
import { usePalette } from "../../theme/theme";
import { fonts, radius, space } from "../../theme/tokens";
import { MobileLivingCompanion } from "../MobileLivingCompanion";
import { PocketButton, PocketInput } from "../pocket";

let draft: ProfileDraft | undefined;
useSettings.subscribe((next, prev) => {
  if (next.server === prev.server && next.deviceId === prev.deviceId) return;
  draft?.invalidate();
  draft = undefined;
});

function writer() {
  if (draft) return draft;
  const instance: ProfileDraft = createProfileDraft({
    current: () => instance === draft,
    async rename(name) {
      if (useAssistantConfig.getState().config?.name !== name) await changeConfig({ name });
      if (instance !== draft) return;
      await pushGlobalAppearanceSettings({ customName: name }, { requireSync: true });
      if (instance === draft) useSettings.getState().set({ assistantCustomName: name });
    },
    async choose(id) {
      const { id: companionId } = resolveMobileCompanionCharacter(id);
      await pushGlobalAppearanceSettings({ avatarId: companionId }, { requireSync: true });
      if (instance === draft) useSettings.getState().set({ companionId });
    },
    async latestBase() {
      await loadPrompts();
      const { prompts, promptsError } = useAssistantConfig.getState();
      if (promptsError) throw new Error(promptsError);
      return prompts?.find(p => p.id === "base");
    },
    async writeBase(patch) {
      if ("reset" in patch) await resetPrompt("base");
      else await savePrompt("base", patch.text);
    },
  });
  draft = instance;
  return instance;
}

export function usePhoneProfile() {
  useConfigWatch("config");
  useConfigWatch("prompts");
  const cfg = useAssistantConfig(s => s.config);
  const prompts = useAssistantConfig(s => s.prompts);
  const error = useAssistantConfig(s => s.promptsError || s.configError);
  const avatar = useSettings(s => s.companionId);
  const nickname = useSettings(s => s.assistantCustomName);
  const journal = writer();
  const state = useSyncExternalStore(journal.subscribe, journal.getSnapshot, journal.getSnapshot);
  const reduced = useReducedMotionFlag();
  const editingText = useRef(false);
  useEffect(() => () => journal.dismiss(), [journal]);
  useEffect(() => {
    if (state.phase !== "saved" || !editingText.current) return;
    editingText.current = false;
    if (!reduced) void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => undefined);
  }, [state.phase, reduced]);

  const base = prompts?.find(p => p.id === "base");
  const prefs = readPreferences(base?.text ?? "");
  return {
    cfg, prompts, state, journal, reduced,
    unavailable: prefs.error || error || (prompts && !base ? "尚未读到偏好" : ""),
    ready: !!base && !prefs.error,
    values: { name: nickname || cfg?.name || "", avatar, ...prefs, ...state.draft },
    edit(field: ProfileField, value: string) {
      if (field === "avatar") {
        if (!reduced) void Haptics.selectionAsync().catch(() => undefined);
      } else editingText.current = true;
      journal.edit(field, value);
    },
  };
}

export type PhoneProfile = ReturnType<typeof usePhoneProfile>;
const FIELDS = {
  name: ["助理名字", "给助理起个名字"],
  style: ["定位与说话风格", "例如：做我的编辑，先说结论"],
  address: ["我的称呼", "希望助理怎么称呼你？"],
  habits: ["工作习惯", "例如：上午专心写作，下午再约会议"],
} as const;

export function ProfileInput({ profile, field }: { profile: PhoneProfile; field: keyof typeof FIELDS }) {
  const p = usePalette();
  const [label, placeholder] = FIELDS[field];
  return (
    <View style={{ gap: space.xs }}>
      <Text variant="labelLarge" style={{ color: p.muted }}>{label}</Text>
      <PocketInput
        testID={`profile-${field}`} accessibilityLabel={label}
        value={profile.values[field]} editable={field === "name" ? !!profile.cfg : profile.ready}
        maxLength={field === "name" ? PROFILE_NAME_LIMIT : undefined}
        returnKeyType="done" placeholder={placeholder}
        onChangeText={value => profile.edit(field, value)}
        onBlur={() => profile.journal.dismiss()}
        onSubmitEditing={() => profile.journal.dismiss()}
      />
    </View>
  );
}

export function SaveNote({ profile }: { profile: PhoneProfile }) {
  const p = usePalette();
  const { state, journal, unavailable, ready } = profile;
  const issue = state.error || unavailable;
  return (
    <View style={{ gap: space.xs }}>
      <Text
        testID="profile-status" accessibilityLiveRegion="polite" variant="bodySmall"
        style={{ color: issue ? p.error : state.phase === "saved" ? p.mint : p.muted, textAlign: "center" }}
      >
        {issue || (ready ? profileSaveLabel(state.phase) : "正在读取偏好…")}
      </Text>
      {issue ? (
        <View style={{ flexDirection: "row", justifyContent: "center", gap: space.sm }}>
          {state.error ? (
            <>
              <PocketButton size="sm" variant="soft" onPress={() => void journal.flush()}>重试</PocketButton>
              <PocketButton size="sm" variant="ghost" onPress={journal.discard}>放弃改动</PocketButton>
            </>
          ) : (
            <PocketButton size="sm" variant="soft" onPress={() => { void loadConfig(); void loadPrompts(); }}>刷新</PocketButton>
          )}
        </View>
      ) : null}
    </View>
  );
}

const TILE_SIZE = 46;

export function PhoneIdentityFields({ profile }: { profile: PhoneProfile }) {
  const p = usePalette();
  const [wrap, setWrap] = useState(false);
  return (
    <View style={{ gap: space.md }}>
      <View
        style={styles.roster} testID="profile-portraits" accessibilityRole="radiogroup"
        onLayout={e => setWrap(e.nativeEvent.layout.width < MOBILE_COMPANION_CHARACTERS.length * TILE_SIZE)}
      >
        {MOBILE_COMPANION_CHARACTERS.map(ch => {
          const selected = ch.id === profile.values.avatar;
          return (
            <View key={ch.id} style={{ alignItems: "center", width: wrap ? "33%" : "16.5%" }}>
              <Pressable
                accessibilityRole="radio" accessibilityState={{ checked: selected, selected }}
                accessibilityLabel={ch.tagline} onPress={() => { if (!selected) profile.edit("avatar", ch.id); }}
                style={({ pressed }) => [styles.tile, { borderColor: selected ? p.primary : "transparent", opacity: pressed ? .7 : 1 }]}
              >
                <MobileLivingCompanion staticOnly ignoreLiveRig characterId={ch.id} size={38} mood="idle" />
              </Pressable>
            </View>
          );
        })}
      </View>
      <ProfileInput profile={profile} field="name" />
      <ProfileInput profile={profile} field="style" />
      <SaveNote profile={profile} />
    </View>
  );
}

export function ProfileSummary({ profile, status, workspace }: { profile: PhoneProfile; status: string; workspace: string }) {
  const p = usePalette();
  return (
    <View style={{ gap: 2, alignItems: "center" }}>
      <Text variant="titleLarge" numberOfLines={1} style={{ color: p.ink, fontFamily: fonts.bodyBold }}>{profile.values.name || "助理身份卡"}</Text>
      <Text variant="bodySmall" numberOfLines={1} style={{ color: p.muted }}>{status}</Text>
      <Text variant="bodySmall" numberOfLines={1} style={{ color: p.muted }}>{workspace}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  roster: { flexDirection: "row", justifyContent: "space-evenly", flexWrap: "wrap", rowGap: space.xs },
  tile: { width: TILE_SIZE, height: TILE_SIZE, alignItems: "center", justifyContent: "center", borderWidth: 2, borderRadius: radius.pill },
});
