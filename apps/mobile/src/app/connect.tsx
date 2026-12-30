import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { AppState, Platform, Pressable, ScrollView, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as Haptics from "expo-haptics";
import * as Clipboard from "expo-clipboard";
import { parsePairInput } from "@herdr-pocket/protocol";
import { Card, PageBackground, PairSuccess } from "../components/ui";
import { PocketButton, PocketInput } from "../components/pocket";
import { PocketKeyboardAvoidingView } from "../components/PocketKeyboardAvoidingView";
import { MobileOfficialServerCard } from "../components/MobileOfficialServerCard";
import { Mascot, Sparkle } from "../components/Mascot";
import { usePalette } from "../theme/theme";
import { fonts, space } from "../theme/tokens";
import { completePairing, defaultDeviceName, friendlyError } from "../lib/session";
import { resolvePairSuccessPresentation } from "../lib/mobilePairingMode";
import { mobileRouter } from "../lib/routerReadiness";
import { useSafeWindowDimensions } from "../lib/safeWindowDimensions";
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
  const { width, height } = useSafeWindowDimensions();
  const compact = width <= 360 || height <= 720;
  const lastServer = useSettings((s) => s.lastServer);
  // One box takes a pair link, "server code", or just the code.
  const [input, setInput] = useState("");
  const [server, setServer] = useState(lastServer ?? "");
  const [editServer, setEditServer] = useState(!lastServer);
  const [name, setName] = useState(defaultDeviceName());
  const [editName, setEditName] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pairedServer, setPairedServer] = useState<string | null>(null);
  const paired = pairedServer !== null;
  const pairSuccess = paired ? resolvePairSuccessPresentation(pairedServer) : null;
  const redirectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (redirectTimerRef.current) clearTimeout(redirectTimerRef.current);
  }, []);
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
      setPairedServer(srv);
      if (redirectTimerRef.current) clearTimeout(redirectTimerRef.current);
      redirectTimerRef.current = setTimeout(() => {
        mobileRouter.replace("/");
      }, 1200);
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
          contentContainerStyle={{
            paddingTop: insets.top + (compact ? space.md : space.xl),
            paddingHorizontal: compact ? space.md : space.xl,
            paddingBottom: space.xxl + (Platform.OS === "ios" ? insets.bottom : 0),
            gap: compact ? space.md : space.lg,
          }}
        >
          {reopen && <PocketButton variant="text" icon="arrow-left" disabled={busy || paired} onPress={reopen}>返回对话</PocketButton>}
          <View style={{ alignItems: "center", gap: compact ? 6 : space.sm }}>
            <Mascot size={compact ? 68 : 92} mood="default" />
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <Text style={{ fontFamily: fonts.cute, fontSize: compact ? 26 : 30, lineHeight: compact ? 32 : 38, color: p.ink }}>Atmamis</Text>
              <Sparkle size={15} />
            </View>
            <Text style={{ color: p.muted, textAlign: "center", fontSize: compact ? 12.5 : 13.5, lineHeight: 19 }}>
              把每台电脑上的 Agent 装进口袋，随时查看与回复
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

          <Card style={{ padding: compact ? space.md : space.lg, gap: compact ? 10 : space.md }}>
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <Text style={{ fontFamily: fonts.bodyBold, color: p.ink, fontSize: 15 }}>连接这台手机</Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="试用演示"
                disabled={busy}
                hitSlop={8}
                onPress={() => pair("mock://demo", "DEMO")}
                style={({ pressed }) => ({
                  paddingHorizontal: 10,
                  paddingVertical: 4,
                  borderRadius: 999,
                  backgroundColor: pressed ? p.surface3 : p.accentContainer,
                  opacity: busy ? 0.5 : 1,
                })}
              >
                <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12, color: p.accentText }}>试用演示</Text>
              </Pressable>
            </View>
            <Text style={{ color: p.muted, fontSize: 13, lineHeight: 18.5 }}>
              扫另一台设备或电脑 <Text style={{ fontFamily: fonts.mono, color: p.ink, fontSize: 12.5 }}>hrp pair</Text> 二维码，或粘贴邀请链接即可连上。
            </Text>
            <PocketButton size={compact ? "md" : "lg"} icon="qrcode-scan" onPress={() => mobileRouter.push("/scan")}>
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
                  const hit = parsePairInput(t);
                  if (hit?.server && hit?.code) {
                    setServer(hit.server);
                    setInput(hit.code);
                    setEditServer(false);
                    setError(null);
                    return;
                  }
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

          <MobileOfficialServerCard
            serverUrl={useServer}
            deviceName={name}
            onSignedIn={(oauthSession, enrolled) => {
              if (!server.trim() && oauthSession.serverUrl) {
                setServer(oauthSession.serverUrl);
                setEditServer(false);
              }
              if (enrolled) {
                Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => undefined);
                setPairedServer(oauthSession.serverUrl || useServer);
                if (redirectTimerRef.current) clearTimeout(redirectTimerRef.current);
                redirectTimerRef.current = setTimeout(() => {
                  mobileRouter.replace("/");
                }, 1200);
              }
            }}
          />

          <PocketButton variant="text" size="sm" onPress={() => pair("mock://demo", "DEMO")} disabled={busy} style={{ alignSelf: "center" }}>
            还没有服务器？先逛逛演示数据
          </PocketButton>
        </ScrollView>
      </PocketKeyboardAvoidingView>
      {pairSuccess ? <PairSuccess badge={pairSuccess.badge} title={pairSuccess.title} sub={pairSuccess.sub} /> : null}
    </PageBackground>
  );
}
