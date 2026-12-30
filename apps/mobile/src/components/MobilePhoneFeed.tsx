import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { Text } from "react-native-paper";
import type { WorkspaceState } from "@herdr-pocket/protocol";
import { activityOwner } from "../lib/mobilePhoneActivity";
import { currentActivityContext } from "../lib/mobilePhoneSessionActivity";
import {
  importedFeedTask, phoneFeedSources, publicFeedUrl, readPublicPhoneFeed,
  type PhoneFeedSource, type PhoneFeedStory,
} from "../lib/mobilePhoneFeed";
import type { MobilePhoneSkinPalette } from "../lib/mobilePhoneSkins";
import { fonts } from "../theme/tokens";

type Directory = WorkspaceState["entries"];
type FeedState = {
  owner: string;
  directory?: Directory;
  feeds: Map<string, readonly PhoneFeedStory[]>;
  pending?: string;
  feedback?: string;
};

function mergedDirectory(loaded: Directory | undefined, board: Directory | undefined) {
  const rows = { ...loaded };
  for (const [key, entry] of Object.entries(board ?? {})) {
    if (entry.dirty || entry.sent || entry.conflict || !rows[key] || rows[key].version <= entry.version) rows[key] = entry;
  }
  return rows;
}

export function usePhoneSubscriptions(owner: string | null, board: Directory | undefined) {
  const [state, setState] = useState<FeedState>();
  if (state && state.owner !== owner) setState(undefined);
  const active = owner && state?.owner === owner ? state : undefined;
  const run = useRef<AbortController | null>(null);
  const directory = useMemo(() => mergedDirectory(active?.directory, board), [active?.directory, board]);
  const sources = useMemo(() => owner ? phoneFeedSources(directory) : [], [owner, directory]);
  const stories = useMemo(() => {
    const byId = new Map<string, PhoneFeedStory>();
    for (const source of sources) {
      for (const item of active?.feeds.get(source.key) ?? []) byId.set(item.id, item);
    }
    return [...byId.values()];
  }, [active?.feeds, sources]);

  useEffect(() => () => {
    run.current?.abort();
    run.current = null;
  }, [owner]);

  async function perform(key: string, action: (current: () => boolean, signal: AbortSignal) => Promise<Partial<FeedState>>) {
    if (run.current || !owner || activityOwner(currentActivityContext()) !== owner) return;
    const ctrl = new AbortController();
    run.current = ctrl;
    const current = () => ctrl === run.current && !ctrl.signal.aborted && activityOwner(currentActivityContext()) === owner;
    const start = active ?? { owner, feeds: new Map<string, readonly PhoneFeedStory[]>() };
    setState({ ...start, pending: key, feedback: undefined });
    try {
      const result = await action(current, ctrl.signal);
      if (current()) setState({ ...start, ...result });
    } catch {
      if (current()) setState({ ...start, feedback: key === "task" ?
        "未确认任务写入，请先核对日历" : key === "open" ? "暂时无法打开原文" : "无法刷新，请检查来源及连接" });
    } finally {
      ctrl.abort();
      if (run.current === ctrl) run.current = null;
    }
  }

  const sync = () => perform("directory", async (current, signal) => {
    const { loadPhoneFeedDirectory } = await import("../lib/mobilePhoneFeedWorkspace");
    const next = await loadPhoneFeedDirectory(current, signal);
    const enabled = phoneFeedSources(next);
    const feeds = new Map(active?.feeds);
    for (const key of feeds.keys()) if (!enabled.some(s => s.key === key)) feeds.delete(key);
    return { directory: next, feeds, feedback: enabled.length ? "订阅目录已更新" : "尚未开启公开订阅" };
  });

  const refresh = (source: PhoneFeedSource) => perform(source.key, async (current, signal) => {
    const { loadPhoneFeedDirectory } = await import("../lib/mobilePhoneFeedWorkspace");
    const next = await loadPhoneFeedDirectory(current, signal);
    const confirmed = phoneFeedSources(next).find(s => s.key === source.key);
    if (!confirmed) return { directory: next, feedback: "该订阅已变更，请重新选择" };
    const { fetch } = await import("expo/fetch");
    if (!current()) throw Error("连接已切换");
    const request = new AbortController();
    const cancel = () => request.abort();
    signal.addEventListener("abort", cancel);
    const timer = setTimeout(cancel, 8000);
    try {
      const news = await readPublicPhoneFeed(confirmed, fetch, request.signal);
      const feeds = new Map(active?.feeds);
      feeds.delete(source.key);
      feeds.set(source.key, news);
      if (feeds.size > 12) feeds.delete(feeds.keys().next().value!);
      return { directory: next, feeds, feedback: news.length ? "已更新 " + news.length + " 条" : "此来源暂无可读条目" };
    } finally {
      signal.removeEventListener("abort", cancel);
      clearTimeout(timer);
      request.abort();
    }
  });

  const open = (href: string) => perform("open", async current => {
    const url = publicFeedUrl(href);
    const { Linking } = await import("react-native");
    if (!url || !current()) throw Error("不能打开此地址");
    await Linking.openURL(url);
    return {};
  });

  const save = (item: PhoneFeedStory) => perform("task", async (current, signal) => {
    const { savePhoneFeedTask } = await import("../lib/mobilePhoneFeedWorkspace");
    await savePhoneFeedTask(item, current, signal);
    return { feedback: "已加入日历任务" };
  });

  return { sources, stories, feedback: active?.feedback, pending: active?.pending, sync, refresh, open, save,
    imported: (story: PhoneFeedStory) => importedFeedTask(directory, story) };
}

type FeedProps = {
  feed: ReturnType<typeof usePhoneSubscriptions>;
  skin: MobilePhoneSkinPalette;
};

export function PhoneFeedSources({ feed, skin }: FeedProps) {
  return (
    <View>
      <View style={styles.header}>
        <Text style={[styles.title, { color: skin.ink }]}>公开订阅</Text>
        <Pressable accessibilityRole="button" testID="phone-subscriptions-sync" disabled={!!feed.pending}
          onPress={feed.sync} style={styles.button}>
          <Text style={[styles.action, { color: skin.online }]}>{feed.pending === "directory" ? "同步中" : "同步目录"}</Text>
        </Pressable>
      </View>
      {!feed.sources.length ? (
        <Text style={[styles.caption, { color: skin.muted }]}>同步已开启的 GitHub 与 RSS 订阅。仅在点按刷新时读取公开内容。</Text>
      ) : null}
      {feed.sources.map((source, index) => (
        <View key={source.key} style={[styles.line, { borderBottomColor: skin.line }]}>
          <View style={styles.copy}>
            <Text style={[styles.name, { color: skin.ink }]}>{source.name}</Text>
            <Text style={[styles.caption, { color: skin.muted }]}>
              {!source.home ? "请在电脑检查订阅地址" : source.kind === "rss" ? "RSS · 仅在浏览器查看" :
                source.kind === "issues" ? "GitHub · 公开问题" : "GitHub · 公开版本"}
            </Text>
          </View>
          {source.home ? <Pressable accessibilityRole="link" style={styles.button} disabled={!!feed.pending}
            accessibilityLabel={"在浏览器打开 " + new URL(source.home).hostname}
            onPress={() => feed.open(source.home!)}>
            <Text style={[styles.action, { color: skin.online }]}>源站</Text>
          </Pressable> : null}
          {source.repository ? (
            <Pressable accessibilityRole="button" style={styles.button} disabled={!!feed.pending}
              testID={"phone-subscriptions-refresh-" + index} onPress={() => feed.refresh(source)}>
              <Text style={[styles.action, { color: skin.online }]}>{feed.pending === source.key ? "读取中" : "刷新"}</Text>
            </Pressable>
          ) : null}
        </View>
      ))}
    </View>
  );
}

export function PhoneFeedActions({ feed, skin, item }: FeedProps & { item: PhoneFeedStory }) {
  const saved = feed.imported(item);
  return (
    <View style={styles.actions}>
      <Pressable accessibilityRole="link" testID="phone-subscriptions-original" disabled={!!feed.pending}
        style={styles.button} onPress={() => feed.open(item.url)}>
        <Text style={[styles.action, { color: skin.online }]}>浏览器打开原文</Text>
      </Pressable>
      <Pressable accessibilityRole="button" testID="phone-subscriptions-task" disabled={!!feed.pending || saved}
        style={styles.button} onPress={() => feed.save(item)}>
        <Text style={[styles.action, { color: saved ? skin.muted : skin.online }]}>
          {saved ? "已转任务" : feed.pending === "task" ? "正在保存" : "转为任务"}
        </Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  header: { flexDirection: "row", alignItems: "center", gap: 8 },
  title: { flex: 1, fontFamily: fonts.bodyBold, fontSize: 13 },
  line: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", columnGap: 8, paddingVertical: 7, borderBottomWidth: StyleSheet.hairlineWidth },
  copy: { flexGrow: 1, flexShrink: 1, flexBasis: 110, gap: 3 },
  name: { fontSize: 13.5, fontFamily: fonts.bodySemi },
  caption: { fontSize: 11.5, lineHeight: 16 },
  action: { fontSize: 12.5, fontFamily: fonts.bodySemi },
  button: { minHeight: 40, minWidth: 36, alignItems: "center", justifyContent: "center" },
  actions: { flexDirection: "row", flexWrap: "wrap", columnGap: 18, paddingLeft: 26 },
});
