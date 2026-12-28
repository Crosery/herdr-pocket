import { lazy, Suspense, useEffect, useState } from "react";
import { AppState, Platform, Pressable, ScrollView, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { router } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as Haptics from "expo-haptics";
import * as Clipboard from "expo-clipboard";
import { parsePairInput } from "@herdr-pocket/protocol";
import { Card, PageBackground, PairSuccess } from "../components/ui";
import { PocketButton, PocketInput } from "../components/pocket";
import { PocketKeyboardAvoidingView } from "../components/PocketKeyboardAvoidingView";
import { Mascot, Sparkle } from "../components/Mascot";
import { usePalette } from "../theme/theme";
import { fonts, space } from "../theme/tokens";
import { completePairing, defaultDeviceName, friendlyError } from "../lib/session";
import { useSettings } from "../lib/store";

const bare = (url: string) => url.replace(/^https?:\/\//i, "");

const FirstLocal = process.env.EXPO_PUBLIC_POCKET_FIRST_CHAT === "1"
  ? lazy(async () => ({default:(await import("../components/first/FirstMobileEntry")).LocalFirstMobileEntry})) : null;

export default function ConnectScreen() {
  if (!FirstLocal) return <ConnectionForm/>;
  return <Suspense fallback={<PageBackground><View/></PageBackground>}>
    <FirstLocal original={reopen=><ConnectionForm reopen={reopen}/>}/>
  </Suspense>;
}

function ConnectionForm({reopen}:{reopen?:()=>void}) {
  const p = usePalette();
  const insets = useSafeAreaInsets();
  const lastServer = useSettings((s) => s.lastServer);
  // One box takes a pair link, "server code", or just the code.
  const [input, setInput] = useState("");
  const [server, setServer] = useState(lastServer ?? "");
  const [editServer, setEditServer] = useState(!lastServer);
  const [name, setName] = useState(defaultDeviceName());
  const [editName, setEditName] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [paired, setPaired] = useState(false);
  // An invite link copied from a chat or the invite page: offered as a one-tap connect.
  const [clip, setClip] = useState<{ server: string; code: string } | null>(null);
  const [clipDismissed, setClipDismissed] = useState<string | null>(null);

  useEffect(() => {
    const look = async () => {
      if (!(await Clipboard.hasStringAsync().catch(() => false))) return setClip(null);
      const text = (await Clipboard.getStringAsync().catch(() => "")).trim();
      const hit = text.length <= 500 ? parsePairInput(text) : null;
      setClip(hit?.server ? { server: hit.server, code: hit.code } : null);
    };
    void look();
    const sub = AppState.addEventListener("change", (st) => st === "active" && void look());
    return () => sub.remove();
  }, []);

  const parsed = parsePairInput(input);
  const useServer = parsed?.server ?? server.trim();
  const ready = !!parsed && !!useServer;
  const needsServer = !!parsed && !useServer;

  async function pair(srv: string, code: string) {
    setBusy(true);
    setError(null);
    try {
      await completePairing(srv, code, name);
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => undefined);
      setPaired(true);
      setTimeout(() => router.replace("/"), 1200);
    } catch (e) {
      setError(friendlyError(e));
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error).catch(() => undefined);
    } finally {
      setBusy(false);
    }
  }

  async function paste() {
    const text = (await Clipboard.getStringAsync().catch(() => "")).trim();
    if (!text) {
      setError("剪贴板里没有内容");
      return;
    }
    setError(parsePairInput(text) ? null : "剪贴板里的内容不像邀请链接或配对码");
    setInput(text);
  }

  const line = { flexDirection: "row" as const, alignItems: "center" as const, gap: space.sm, minHeight: 32 };

  return (
    <PageBackground>
      <PocketKeyboardAvoidingView style={{ flex: 1 }}>
        <ScrollView
          keyboardShouldPersistTaps="handled"
          // On iOS the demo link at the end stays clear of the home indicator; Android keeps its spacing.
          contentContainerStyle={{ paddingTop: insets.top + space.xxl, paddingHorizontal: space.xl, paddingBottom: space.xxl + (Platform.OS === "ios" ? insets.bottom : 0), gap: space.xl }}
        >
          {reopen && <PocketButton variant="text" icon="arrow-left" disabled={busy || paired} onPress={reopen}>返回对话</PocketButton>}
          <View style={{ alignItems: "center", gap: space.md }}>
            <Mascot size={104} mood="default" />
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <Text style={{ fontFamily: fonts.cute, fontSize: 32, lineHeight: 42, color: p.ink }}>Herdr Pocket</Text>
              <Sparkle size={16} />
            </View>
            <Text style={{ color: p.muted, textAlign: "center", lineHeight: 21 }}>
              把每台电脑上的 agent 装进口袋{"\n"}随时看看它们在忙什么，需要你时马上回一句
            </Text>
          </View>

          {clip && clipDismissed !== clip.code ? (
            <Card style={{ padding: space.lg, gap: space.md, borderWidth: 1.5, borderColor: p.primary }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                <Sparkle size={14} />
                <Text style={{ flex: 1, fontFamily: fonts.bodyBold, color: p.ink, fontSize: 15 }}>剪贴板里有一个邀请</Text>
              </View>
              <Text numberOfLines={2} style={{ color: p.muted, fontSize: 13.5, lineHeight: 20 }}>
                {bare(clip.server)} · <Text style={{ fontFamily: fonts.mono, color: p.ink }}>{clip.code}</Text>
              </Text>
              <View style={{ flexDirection: "row", gap: space.sm }}>
                <PocketButton grow icon="link-variant" onPress={() => pair(clip.server, clip.code)} loading={busy} disabled={busy}>
                  用它连接
                </PocketButton>
                <PocketButton variant="ghost" onPress={() => setClipDismissed(clip.code)} disabled={busy}>
                  不用
                </PocketButton>
              </View>
            </Card>
          ) : null}

          <Card style={{ padding: space.xl, gap: space.md }}>
            <Text style={{ fontFamily: fonts.bodyBold, color: p.ink, fontSize: 15 }}>连接这台手机</Text>
            <Text style={{ color: p.muted, fontSize: 13.5, lineHeight: 20 }}>
              扫一下已连上的手机里“设备 → 邀请设备”的二维码，或电脑上 <Text style={{ fontFamily: fonts.mono, color: p.ink, fontSize: 13 }}>hrp pair</Text> 显示的二维码，一步连上。新服务器就扫它启动时显示的二维码。收到邀请链接的话，直接点开它。
            </Text>
            <PocketButton size="lg" icon="qrcode-scan" onPress={() => router.push("/scan")}>
              扫码配对
            </PocketButton>

            <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, marginTop: space.xs }}>
              <View style={{ flex: 1, height: 1, backgroundColor: p.divider }} />
              <Text style={{ color: p.faint, fontSize: 12 }}>扫不了就输入</Text>
              <View style={{ flex: 1, height: 1, backgroundColor: p.divider }} />
            </View>

            <PocketInput
              icon="key-variant"
              accessibilityLabel="邀请链接或配对码"
              placeholder="邀请链接或配对码"
              value={input}
              onChangeText={(t) => {
                setInput(t);
                setError(null);
              }}
              autoCapitalize="characters"
              trailing={
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="从剪贴板粘贴"
                  onPress={paste}
                  style={({ pressed }) => ({ width: 44, height: 44, borderRadius: 22, alignItems: "center", justifyContent: "center", backgroundColor: pressed ? p.surface3 : "transparent" })}
                >
                  <MaterialCommunityIcons name="content-paste" size={20} color={p.accentText} />
                </Pressable>
              }
            />

            {parsed?.server ? (
              <View style={line}>
                <Text style={{ color: p.faint, fontSize: 13 }}>服务器</Text>
                <Text numberOfLines={1} style={{ flex: 1, color: p.ink, fontFamily: fonts.mono, fontSize: 12.5 }}>
                  {bare(parsed.server)}
                </Text>
                <Text style={{ color: p.faint, fontSize: 12 }}>来自链接</Text>
              </View>
            ) : editServer ? (
              <PocketInput
                icon="server-network"
                accessibilityLabel="服务器地址"
                placeholder="https://pocket.example.com"
                value={server}
                onChangeText={(t) => {
                  setServer(t);
                  setError(null);
                }}
                autoCapitalize="none"
                keyboardType="url"
                mono
              />
            ) : (
              <View style={line}>
                <Text style={{ color: p.faint, fontSize: 13 }}>服务器</Text>
                <Text numberOfLines={1} style={{ flex: 1, color: p.ink, fontFamily: fonts.mono, fontSize: 12.5 }}>
                  {bare(server)}
                </Text>
                <Pressable hitSlop={10} accessibilityRole="button" onPress={() => setEditServer(true)}>
                  <Text style={{ color: p.accentText, fontFamily: fonts.bodySemi, fontSize: 13 }}>更换</Text>
                </Pressable>
              </View>
            )}

            {editName ? (
              <PocketInput icon="cellphone" accessibilityLabel="这台手机的名字" placeholder="这台手机的名字" value={name} onChangeText={setName} />
            ) : (
              <View style={line}>
                <Text style={{ color: p.faint, fontSize: 13 }}>手机名</Text>
                <Text numberOfLines={1} style={{ flex: 1, color: p.ink, fontSize: 13.5 }}>
                  {name}
                </Text>
                <Pressable hitSlop={10} accessibilityRole="button" onPress={() => setEditName(true)}>
                  <Text style={{ color: p.accentText, fontFamily: fonts.bodySemi, fontSize: 13 }}>改名</Text>
                </Pressable>
              </View>
            )}

            {error ? (
              <View accessibilityRole="alert" style={{ flexDirection: "row", gap: 6, alignItems: "flex-start" }}>
                <MaterialCommunityIcons name="alert-circle-outline" size={16} color={p.error} style={{ marginTop: 2 }} />
                <Text style={{ flex: 1, color: p.error, fontSize: 13, lineHeight: 19 }}>{error}</Text>
              </View>
            ) : needsServer ? (
              <Text style={{ color: p.faint, fontSize: 12.5, lineHeight: 18 }}>
                只有配对码时还要填服务器地址，也就是电脑登记用的那个地址。扫码或粘贴邀请链接就不用填。
              </Text>
            ) : input.trim() && !parsed ? (
              <Text style={{ color: p.faint, fontSize: 12.5, lineHeight: 18 }}>配对码仅可用一次，有效期见邀请页。</Text>
            ) : null}

            <PocketButton variant="soft" size="lg" onPress={() => parsed && pair(useServer, parsed.code)} loading={busy} disabled={busy || !ready}>
              用配对码连接
            </PocketButton>
          </Card>

          <PocketButton variant="text" size="sm" onPress={() => pair("mock://demo", "DEMO")} disabled={busy} style={{ alignSelf: "center" }}>
            还没有服务器？先逛逛演示数据
          </PocketButton>
        </ScrollView>
      </PocketKeyboardAvoidingView>
      {paired ? <PairSuccess sub="小羊开始帮你盯着啦" /> : null}
    </PageBackground>
  );
}
