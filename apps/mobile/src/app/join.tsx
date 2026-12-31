/** Deep link target: herdrpocket://join?server=...&id=... — another device asks this phone to let it in. */
import { useEffect, useState } from "react";
import { View } from "react-native";
import { Text } from "react-native-paper";
import { useLocalSearchParams } from "expo-router";
import { mobileRouter as router } from "../lib/routerReadiness";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import * as Haptics from "expo-haptics";
import type { Device, JoinRequest } from "@herdr-pocket/protocol";
import { Card, PageBackground } from "../components/ui";
import { PocketButton, PocketSpinner } from "../components/pocket";
import { Mascot } from "../components/Mascot";
import { usePalette } from "../theme/theme";
import { fonts, radius, space } from "../theme/tokens";
import { answerJoinRequest, getJoinRequest, normalizeServer } from "../lib/relay";
import { loadToken } from "../lib/auth";
import { friendlyError, signOut } from "../lib/session";
import { resolveJoinRequestGuard } from "../lib/mobilePairingMode";
import { useSettings } from "../lib/store";

const PLATFORM: Record<string, string> = { darwin: "macOS", macos: "macOS", linux: "Linux", win32: "Windows", windows: "Windows", android: "Android", ios: "iOS", harmony: "HarmonyOS", web: "Web" };

export default function JoinScreen() {
  const p = usePalette();
  const params = useLocalSearchParams<{ server?: string; id?: string }>();
  const mine = useSettings((s) => s.server);
  const [req, setReq] = useState<JoinRequest | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"allow" | "deny" | null>(null);
  const [joined, setJoined] = useState<Device | null>(null);

  const theirs = params.server ? normalizeServer(String(params.server)) : null;
  const id = params.id ? String(params.id) : null;
  const guard = resolveJoinRequestGuard(mine, theirs, id);
  const allowed = guard.kind === "allow";
  const isDemo = guard.kind === "allow" && guard.isDemo;

  useEffect(() => {
    if (!mine || !theirs || !id || !allowed) return;
    let cancelled = false;
    (async () => {
      try {
        const r = await getJoinRequest(mine, (await loadToken()) ?? "mock-token", id);
        if (!cancelled) setReq(r);
      } catch (e) {
        if (!cancelled) setError(friendlyError(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [mine, theirs, id, allowed]);

  async function answer(allow: boolean) {
    if (!mine || !id || !allowed) return;
    setBusy(allow ? "allow" : "deny");
    setError(null);
    try {
      const d = await answerJoinRequest(mine, (await loadToken()) ?? "mock-token", id, allow);
      if (allow && d) {
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => undefined);
        setJoined(d);
      } else router.back();
    } catch (e) {
      setError(friendlyError(e));
    } finally {
      setBusy(null);
    }
  }

  const done = () => (router.canGoBack() ? router.back() : router.replace("/devices"));
  const center = { flex: 1, alignItems: "center" as const, justifyContent: "center" as const, padding: space.xxl, gap: space.md };

  let problem: { title: string; body: string; action?: { label: string; go: () => void } } | null = null;
  if (guard.kind === "invalid" || guard.kind === "mismatch") {
    problem = { title: guard.title, body: guard.body };
  } else if (guard.kind === "unpaired") {
    problem = { title: guard.title, body: guard.body, action: { label: guard.actionLabel, go: () => router.replace("/connect") } };
  } else if (guard.kind === "demo_blocks_real_join") {
    problem = {
      title: guard.title,
      body: guard.body,
      action: {
        label: guard.actionLabel,
        go: () => {
          void signOut().then(() => router.replace("/connect"));
        },
      },
    };
  } else if (error && !req) {
    problem = { title: "没找到这个加入请求", body: error };
  }

  if (problem) {
    return (
      <PageBackground>
        <View style={center}>
          <Mascot mood="waiting" size={104} />
          <Text style={{ fontFamily: fonts.cute, fontSize: 22, color: p.ink, textAlign: "center" }}>{problem.title}</Text>
          <Text style={{ color: p.muted, textAlign: "center", lineHeight: 21 }}>{problem.body}</Text>
          <PocketButton onPress={problem.action?.go ?? done} style={{ marginTop: space.sm }}>
            {problem.action?.label ?? "返回"}
          </PocketButton>
        </View>
      </PageBackground>
    );
  }

  if (joined) {
    return (
      <PageBackground>
        <View style={center}>
          {isDemo ? (
            <View
              style={{
                backgroundColor: p.accentContainer,
                borderWidth: 1,
                borderColor: p.accentBorder,
                borderRadius: radius.pill,
                paddingHorizontal: space.md,
                paddingVertical: space.xs,
              }}
            >
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12, color: p.accentText }}>演示模式 · 本地模拟</Text>
            </View>
          ) : null}
          <Mascot mood="yay" size={150} />
          <Text style={{ fontFamily: fonts.cute, fontSize: 26, lineHeight: 34, color: p.ink, textAlign: "center" }}>
            {isDemo ? `已模拟接入「${joined.name}」` : `“${joined.name}”加入啦`}
          </Text>
          <Text style={{ color: p.muted, textAlign: "center", lineHeight: 21 }}>
            {isDemo
              ? "这是演示模式内的本地模拟设备，不会连接真实电脑或手机。"
              : joined.kind === "host"
                ? "它上线后，上面的 agent 会出现在列表里。"
                : "那台设备已经可以看到你的 agent 了。"}
          </Text>
          <PocketButton size="lg" block onPress={done} style={{ marginTop: space.md }}>
            完成
          </PocketButton>
        </View>
      </PageBackground>
    );
  }

  if (!req) {
    return (
      <PageBackground>
        <View style={center}>
          <PocketSpinner size={28} />
          <Text style={{ color: p.faint }}>正在读取加入请求…</Text>
        </View>
      </PageBackground>
    );
  }

  const host = req.kind === "host";
  return (
    <PageBackground>
      <View style={{ flex: 1, justifyContent: "center", padding: space.xl, gap: space.lg }}>
        <View style={{ alignItems: "center", gap: space.sm }}>
          {isDemo ? (
            <View
              style={{
                backgroundColor: p.accentContainer,
                borderWidth: 1,
                borderColor: p.accentBorder,
                borderRadius: radius.pill,
                paddingHorizontal: space.md,
                paddingVertical: space.xs,
              }}
            >
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12, color: p.accentText }}>演示模式 · 本地模拟</Text>
            </View>
          ) : null}
          <Mascot mood="hello" size={96} />
          <Text style={{ fontFamily: fonts.cute, fontSize: 24, lineHeight: 32, color: p.ink }}>
            {isDemo ? "模拟接入这台演示设备？" : "让它加入吗？"}
          </Text>
        </View>
        <Card style={{ flexDirection: "row", alignItems: "center", gap: space.md, padding: space.lg }}>
          <View style={{ width: 48, height: 48, borderRadius: 24, backgroundColor: host ? p.lavenderContainer : p.accentContainer, alignItems: "center", justifyContent: "center" }}>
            <MaterialCommunityIcons name={host ? "laptop" : "cellphone"} size={24} color={p.ink} />
          </View>
          <View style={{ flex: 1, gap: 3 }}>
            <Text numberOfLines={2} style={{ fontFamily: fonts.bodyBold, fontSize: 17, color: p.ink }}>
              {req.name}
            </Text>
            <Text style={{ color: p.muted, fontSize: 13 }}>{[host ? "电脑" : "手机 / 客户端", PLATFORM[req.platform ?? ""] ?? req.platform].filter(Boolean).join(" · ")}</Text>
          </View>
        </Card>
        <Text style={{ color: p.muted, lineHeight: 21, textAlign: "center" }}>
          {isDemo
            ? "仅用于演示模式内预览设备接入流程，不会连接任何真实设备。"
            : host
              ? "允许后，这台电脑上的 agent 会出现在你的列表里，也能被你的其他设备查看和操作。\n只允许你自己正在操作的设备。"
              : "允许后，那台设备能查看和操作你所有电脑上的 agent。\n只允许你自己正在操作的设备。"}
        </Text>
        {error ? <Text style={{ color: p.error, textAlign: "center" }}>{error}</Text> : null}
        <View style={{ gap: space.sm }}>
          <PocketButton size="lg" loading={busy === "allow"} disabled={!!busy} onPress={() => answer(true)}>
            {isDemo ? "模拟接入" : "允许加入"}
          </PocketButton>
          <PocketButton variant="ghost" loading={busy === "deny"} disabled={!!busy} onPress={() => answer(false)}>
            拒绝
          </PocketButton>
        </View>
      </View>
    </PageBackground>
  );
}
