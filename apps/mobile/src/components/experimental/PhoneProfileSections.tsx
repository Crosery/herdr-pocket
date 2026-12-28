import { useEffect, useState, type ComponentType, type ReactNode } from "react";
import { Pressable, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { PROFILE_SECTIONS, type ProfileSection } from "../../lib/phoneAssistantProfile";
import { usePalette } from "../../theme/theme";
import { fonts, radius, space } from "../../theme/tokens";
import { PocketButton } from "../pocket";

type Subject = ProfileSection | "original";
const sections = Object.keys(PROFILE_SECTIONS) as ProfileSection[];
const icons = { identity: "account-outline", memory: "book-open-outline", model: "tune-variant" } as const;

export type ProfileBodyProps = {
  subject: Subject;
  open: (page: "models" | "voice" | "memories" | "prompts" | "portrait", promptId?: string) => void;
};
let loaded: ComponentType<ProfileBodyProps> | null = null;

/** The capability switches stay live even before models and prompts load.
 * Only import the editor stack when its sheet is actually on screen. */
export function PhoneProfileSections({ name, open, children }: {
  name: string; open: ProfileBodyProps["open"]; children: ReactNode;
}) {
  const p = usePalette();
  const [subject, setSubject] = useState<Subject | null>("model");
  const [Body, setBody] = useState(() => loaded);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (Body) return;
    let mounted = true;
    void import("./PhoneProfileEditor").then(module => {
      loaded = module.PhoneProfileEditor;
      if (mounted) setBody(() => module.PhoneProfileEditor);
    }).catch(() => { if (mounted) setFailed(true); });
    return () => { mounted = false; };
  }, [Body]);

  function editor(selected: Subject) {
    if (Body) return <Body subject={selected} open={open} />;
    if (!failed) return <Text style={{ color: p.muted }}>正在读取设置…</Text>;
    const fallback = { identity: "portrait", memory: "memories", model: "models", original: "prompts" } as const;
    return <PocketButton variant="ghost" onPress={() => open(fallback[selected])}>打开详细设置</PocketButton>;
  }

  return (
    <View style={{ gap: space.sm }} testID="assistant-core">
      {sections.map(key => {
        const expanded = subject === key;
        const summary = key === "identity" ? name : key === "memory" ? "称呼与习惯" : "模型与语音";
        return (
          <View key={key} testID={`core-${key}`} style={{ borderWidth: 1, borderColor: p.divider, borderRadius: radius.card }}>
            <Pressable
              accessibilityRole="button" accessibilityLabel={PROFILE_SECTIONS[key]} accessibilityState={{ expanded }}
              style={({ pressed }) => ({
                flexDirection: "row", gap: space.sm, paddingHorizontal: space.md, minHeight: 48,
                alignItems: "center", opacity: pressed ? .72 : 1,
              })}
              onPress={() => setSubject(expanded ? null : key)}
            >
              <MaterialCommunityIcons name={icons[key]} size={21} color={p.accentText} />
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 15, color: p.ink }}>{PROFILE_SECTIONS[key]}</Text>
              <Text numberOfLines={1} style={{ color: p.muted, fontSize: 12, flex: 1 }}>{expanded ? "" : summary}</Text>
              <MaterialCommunityIcons name={expanded ? "chevron-up" : "chevron-down"} size={19} color={p.muted} />
            </Pressable>
            {expanded ? (
              <>
                <View style={{ paddingHorizontal: space.md, paddingBottom: key === "model" ? 0 : space.sm }}>{editor(key)}</View>
                {key === "model" ? children : null}
              </>
            ) : null}
          </View>
        );
      })}
      <PocketButton variant="text" icon="code-tags" onPress={() => setSubject(subject === "original" ? null : "original")}>
        高级提示词原文
      </PocketButton>
      {subject === "original" ? editor(subject) : null}
    </View>
  );
}
