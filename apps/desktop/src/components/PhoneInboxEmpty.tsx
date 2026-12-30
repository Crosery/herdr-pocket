import { useState } from "react";
import { ArrowLeft, CircleAlert, Contact, Inbox, Mail, MessageCircleMore, Plus, RefreshCw, Rss } from "lucide-react";
import type { AssistantPhoneAccount } from "../lib/assistantPhoneTypes";
import { assistantSourcesStore } from "../lib/assistantSourcesStore";
import { phoneSyncIssue, phoneSyncReasons, phoneSyncStore, retryPhoneSync, type PhoneSyncIssue } from "../lib/phoneSyncState";
import { openPhone, openPartnerPage, startPhoneSourceSetup, type InboxFilter } from "../lib/phoneNavigation";
import { PocketButton } from "./PocketUI";
import { SocialBrandIcon } from "./SocialBrandIcons";

export type EmptySources = {
  accounts: readonly AssistantPhoneAccount[];
  assistantId: string;
  filter: InboxFilter;
};

type Recovery = {
  hint: string;
  action: string;
  guide?: { title: string; steps: readonly string[]; verify: string };
};

const pairing = {
  title: "重新配对", steps: ["向管理员获取新配对码，", "配对后再验证本机授权。"], verify: "验证授权",
};
const recovery: Record<PhoneSyncIssue, Recovery> = {
  unauthorized: { hint: "本机需要重新配对。", action: "查看配对方法", guide: pairing },
  unpaired: { hint: "此设备还没有同步凭据。", action: "查看配对方法", guide: pairing },
  forbidden: {
    hint: "当前设备无权读取消息。", action: "查看授权方法",
    guide: { title: "申请同步权限", steps: ["请管理员为本机开通", "消息同步权限。"], verify: "验证权限" },
  },
  unsupported: {
    hint: "需要更新中继服务。", action: "查看升级方法",
    guide: { title: "升级中继", steps: ["请管理员升级中继服务，", "重启服务后再验证连接。"], verify: "验证连接" },
  },
  timeout: { hint: "中继响应较慢，请稍后再试。", action: "重试" },
  offline: { hint: "请先确认网络可用。", action: "重新连接" },
  disconnected: { hint: "连接中继后即可接收消息。", action: "验证连接" },
  service: { hint: "请稍后再试。", action: "重试" },
};

function SyncRecovery({ issue, account, loading }: {
  issue?: PhoneSyncIssue;
  account?: AssistantPhoneAccount;
  loading: boolean;
}) {
  const [details, setDetails] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const busy = loading || retrying;
  const flow = issue && recovery[issue];
  const guide = details && flow?.guide;
  const pairingNeeded = account?.liveState === "needs_pairing";
  const title = issue ? phoneSyncReasons[issue] : pairingNeeded ? "应用账号待配对" : "应用账号未连接";
  const hint = flow?.hint ?? (pairingNeeded ? "需要重新配对。" : "请检查应用授权。");
  const retry = async () => {
    setRetrying(true);
    try { await retryPhoneSync(); } finally { setRetrying(false); }
  };
  return (
    <div className="ap-empty" data-testid="assistant-phone-empty" data-state={busy ? "loading" : "error"}>
      <span className="ap-inbox-emblem" aria-hidden>{busy ? <Inbox /> : <CircleAlert />}</span>
      <strong role="status">{busy ? "正在同步消息" : guide ? guide.title : title}</strong>
      {!busy && <>
        {account && (
          <div className="ap-sync-account">
            <SocialBrandIcon brand={account.channel} size={16} />
            <bdi className="truncate">{account.displayName || account.channelLabel}</bdi>
          </div>
        )}
        <p>{guide ? guide.steps.map(step => <span key={step}>{step}</span>) :
          details && account ? "选择对应应用，重新连接账号。" : hint}</p>
        {account && details ? (
          <PocketButton variant="soft" size="sm" data-testid="phone-repair-account"
            onClick={() => account.assistantId === "main" ? startPhoneSourceSetup("accounts")
              : openPhone("sources", account.assistantId)}>管理连接</PocketButton>
        ) : flow?.guide && !details ? (
          <PocketButton variant="soft" size="sm" data-testid="phone-sync-guide"
            onClick={() => setDetails(true)}>{flow.action}</PocketButton>
        ) : (
          <PocketButton variant="soft" size="sm" data-testid="phone-resync"
            onClick={() => { if (account) setDetails(true); void retry(); }}>
            <RefreshCw size={15} />{guide ? guide.verify : flow?.action ?? "检查账号"}
          </PocketButton>
        )}
        {details && (
          <PocketButton variant="ghost" size="sm" className="ap-sync-back" data-testid="phone-sync-back"
            onClick={() => setDetails(false)}><ArrowLeft size={15} />返回</PocketButton>
        )}
      </>}
    </div>
  );
}

export function PhoneInboxEmpty({ accounts, assistantId, filter }: EmptySources) {
  const sync = phoneSyncStore.use(s => s);
  const subscriptions = assistantSourcesStore.use(s =>
    assistantId === "main" && s.sources.some(source => source.enabled));
  if (filter === "team") return (
    <div className="ap-empty" data-testid="assistant-phone-empty" data-state="team">
      <Contact size={29} aria-hidden />
      <strong>还没有助理会话</strong>
      <PocketButton variant="soft" size="sm" onClick={() => openPhone("contacts")}>打开通讯录</PocketButton>
    </div>
  );
  const partner = filter === "partners";
  const updates = filter === "updates";
  const relevant = updates || partner ? [] : accounts;
  const online = relevant.filter(account => account.enabled && account.liveState === "connected");
  const failed = relevant.find(account => account.enabled && (account.liveState === "error" || account.liveState === "needs_pairing"));
  const hasFeed = subscriptions && updates;
  const channels = new Map(online.map(account => [account.channel, account.channelLabel]));
  const linked = channels.size > 0 || hasFeed;
  const issue = !partner && !updates && sync.phase === "error" ? phoneSyncIssue(sync.reason) : undefined;
  const loading = !partner && !updates && sync.phase === "loading" && !linked;
  const pending = relevant.some(account => account.enabled && account.liveState === "connecting");
  const Icon = partner ? Contact : updates ? Rss : MessageCircleMore;

  if (issue || failed || loading) {
    return <SyncRecovery key={JSON.stringify([assistantId, filter, issue, failed?.id])}
      issue={issue} account={issue ? undefined : failed} loading={loading} />;
  }
  if (linked) {
    return (
      <div className="ap-empty" data-testid="assistant-phone-empty" data-state="connected">
        <div className="ap-channel-badges">
          {Array.from(channels, ([channel, label]) => (
            <span key={channel} role="img" aria-label={label} title={label}><SocialBrandIcon brand={channel} size={23} /></span>
          ))}
          {hasFeed && <span role="img" aria-label="消息订阅"><Rss size={22} /></span>}
        </div>
        <strong>{updates ? "已订阅 · 暂无新动态" : "已接入 · 暂无新消息"}</strong>
      </div>
    );
  }

  const owner = assistantId === "main";
  const title = partner ? "还没有伙伴消息" : pending ? "正在连接应用" : updates ? "订阅你关心的动态" : "在这里收取消息";
  const action = partner ? "添加伙伴" : updates ? "添加订阅" : !owner && filter === "all" ? "联系主助理" : owner ? "接入消息渠道" : "查看来源";
  return (
    <div className="ap-empty" data-testid="assistant-phone-empty" data-state="unconnected">
      <div className="ap-mail-stack" aria-hidden>
        <span><Mail size={21} strokeWidth={1.6} /></span>
        <span><Icon size={29} strokeWidth={1.7} /></span>
      </div>
      <strong>{title}</strong>
      {!pending && <>
        {!partner && <p>{!owner ? "可直接联系主助理，不需要接入外部账号。"
          : updates ? "新的简报会按时间排列在这里。" : "助理、伙伴和外部应用的私聊与群聊。"}</p>}
        <PocketButton variant="soft" size="sm" data-testid="phone-inbox-connect"
          onClick={() => partner ? openPartnerPage({ kind: "add" })
            : !owner ? openPhone(filter === "all" ? "contacts" : "sources")
            : startPhoneSourceSetup(updates ? "subscriptions" : "accounts")}>
          <Plus size={15} strokeWidth={2} />{action}
        </PocketButton>
      </>}
    </div>
  );
}
