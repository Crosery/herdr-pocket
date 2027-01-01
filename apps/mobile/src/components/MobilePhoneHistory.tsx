import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Pressable, View } from "react-native";
import { Text } from "react-native-paper";
import type { SocialPhoneThread } from "@herdr-pocket/protocol";
import { PhoneHistoryPager } from "../../../../packages/protocol/src/public/phone-activity.ts";
import { mapSocialPhoneThreadsToMobileExternal, type MobileThreadComposerState } from "../lib/mobilePhoneSources";
import type { MobilePhoneSkinPalette } from "../lib/mobilePhoneSkins";
import { loadToken } from "../lib/auth";
import { fetchMobilePhoneHistory, markMobileSocialPhoneThreadRead } from "../lib/mobilePhoneDefaultTheme";

export type MobilePhoneHistory = {
  key: string;
  origin: SocialPhoneThread;
  load: (before: string) => Promise<SocialPhoneThread>;
  onDisplayed?: (page: SocialPhoneThread) => void;
};
const historyMode: MobileThreadComposerState = { mode: "readonly", reason: "历史消息仅供查看，请回到最新消息后再回复。" };

export function mobileHistorySource(ctx: {
  key: string; origin: SocialPhoneThread | null; canAcknowledge: boolean; generationUid?: string;
  server: string | null | undefined; fetchImpl?: typeof fetch; refresh: () => Promise<void>;
  capture: (key: string) => () => boolean;
}): MobilePhoneHistory | undefined {
  const { key, origin, server, generationUid, fetchImpl, capture } = ctx;
  if (!origin) return;
  const authorize = async () => {
    const valid = capture(key);
    const token = await loadToken().catch(() => null);
    if (!valid() || !token) throw new Error("已切换手机");
    return { token, valid };
  };
  return {
    key, origin,
    load: async before => {
      const { token, valid } = await authorize();
      const page = await fetchMobilePhoneHistory(origin, before, generationUid, server, token, fetchImpl);
      if (!valid()) throw new Error("已切换手机");
      return page;
    },
    onDisplayed: ctx.canAcknowledge ? page => {
      if (!page.unreadCount || !page.messages.some(m => m.senderKind === "external")) return;
      void authorize().then(async ({ token, valid }) => {
        const read = await markMobileSocialPhoneThreadRead({ server, token, threadId: origin.id, messages: page.messages, fetchImpl });
        if (valid() && read.ok) await ctx.refresh();
      }).catch(() => { /* A missing grant keeps the unread count intact. */ });
    } : undefined,
  };
}

export function useMobilePhoneHistory(source: MobilePhoneHistory | undefined, skin: MobilePhoneSkinPalette) {
  // The owning pane is keyed by workspace, seat generation, binding and grant.
  const [pager] = useState(() => new PhoneHistoryPager<SocialPhoneThread>());
  const state = useSyncExternalStore(pager.subscribe, pager.snapshot, pager.snapshot);
  const page = state.page;
  const messages = useMemo(() => page ? mapSocialPhoneThreadsToMobileExternal([page], page.assistantId)[0]?.messages : undefined, [page]);
  const seen = useRef<object>(pager); // The opening gesture already owns the first live page.
  useEffect(() => {
    // A refresh replaces the live snapshot, not the page just presented.
    const view = page ?? pager;
    if (!source?.onDisplayed || seen.current === view) return;
    seen.current = view;
    source.onDisplayed(page ?? source.origin);
  }, [page, pager, source]);
  if (!source || (!page && !source.origin.beforeMessageId)) return {};
  const button = (id: string, label: string, action: () => void, disabled = false) => (
    <Pressable testID={id} accessibilityRole="button" accessibilityLabel={label} onPress={action} disabled={disabled}
      style={{ paddingHorizontal: 8, paddingVertical: 9, opacity: disabled ? .55 : 1 }}>
      <Text style={{ fontSize: 12, color: skin.ink }}>{label}</Text>
    </Pressable>
  );
  const move = (direction: "older" | "newer") => void pager.move(direction, source.origin, source.load);
  const controls = (
    <View style={{ backgroundColor: skin.surfaceSoft }}>
      <View style={{ flexDirection: "row", justifyContent: "center", flexWrap: "wrap" }}>
        {(page ?? source.origin).beforeMessageId &&
          button("phone-older-messages", state.loading ? "正在加载…" : "更早消息", () => move("older"), state.loading)}
        {state.path.length > 1 && button("phone-newer-messages", "较新消息", () => move("newer"), state.loading)}
        {page && button("phone-live-messages", "回到最新", pager.live)}
      </View>
      {state.error ? <Text accessibilityRole="alert" style={{ color: skin.ink }}>{state.error}</Text> : null}
    </View>
  );
  return { controls, messages, key: state.path.at(-1), composer: page ? historyMode : undefined };
}
