import { lazy, memo, Suspense, useLayoutEffect, useMemo, useRef } from "react";
import { ArrowLeft, FileText, LayoutGrid, Plus, RadioTower, Search, Signal, ZoomIn } from "lucide-react";
import {
  accountLiveStateLabelOf,
  type AssistantPhoneAccount,
  type AssistantPhoneAttachment,
  type AssistantPhoneChannel,
} from "../lib/assistantPhoneState";
import { PocketButton, PocketIconButton, PocketInput } from "./PocketUI";
import { SocialBrandIcon } from "./SocialBrandIcons";
import { assistantConfigStore } from "../lib/assistant";
import { assistantSourcesStore } from "../lib/assistantSourcesStore";
import { phoneSubscriptionEntries, type PhoneSubscriptionEntry } from "../lib/phoneSubscriptionEntries";
import { taskBoardStore } from "../lib/taskBoardStore";
import "../styles/phone-sources.css";

const Connections = lazy(() => import("./AssistantInlineWorkspace").then(m => ({ default: m.AssistantSocialAccountsSpace })));
const Subscriptions = lazy(() => import("./PhoneSubscriptionEditor").then(m => ({ default: m.PhoneSubscriptionEditor })));
export type PhoneSourceSetup = "connection" | "subscription";

export interface AssistantPhoneAccountRosterProps {
  assistantId: string;
  accounts: readonly AssistantPhoneAccount[];
  activeAccountId: string | null;
  searchQuery: string;
  onSearchChange: (q: string) => void;
  onSelectAccount: (accountId: string | null) => void;
  focus?: "accounts" | "subscriptions";
  setup?: PhoneSourceSetup | null;
  onSetup?: (page: PhoneSourceSetup | null) => void;
  onOpenMainSetup?: () => void;
}

function SourceHeading({ type, count }: {
  type: "accounts" | "subscriptions";
  count: number;
}) {
  const accounts = type === "accounts";
  const Icon = accounts ? Signal : RadioTower;
  return (
    <header className="phone-source-heading">
      <Icon size={16} aria-hidden="true" />
      <strong>{accounts ? "连接" : "消息订阅"} · {count}</strong>
    </header>
  );
}

function SubscriptionRow({ id, name, enabled, error }: PhoneSubscriptionEntry) {
  const status = !enabled ? "paused" : error ? "error" : "active";
  return (
    <li data-testid={`phone-source-subscription-${id}`} data-status={status}>
      <span className="truncate" title={name}>{name}</span>
      <small>{!enabled ? "已暂停" : error ? "同步异常" : "已开启"}</small>
    </li>
  );
}

// Keep this mounted only on the main assistant: the board and legacy connectors are owner-wide.
function SubscriptionList() {
  const sources = assistantSourcesStore.use(s => s);
  const feeds = taskBoardStore.use(s => s.feeds);
  const connectors = assistantConfigStore.use(s => s.config?.connectors);
  const entries = phoneSubscriptionEntries(sources, feeds, connectors);
  return (
    <>
      <SourceHeading type="subscriptions" count={entries.length} />
      <ul className="phone-source-list">
        {entries.map(entry => <SubscriptionRow key={entry.id} {...entry} />)}
      </ul>
    </>
  );
}

function accountStatus(account: AssistantPhoneAccount) {
  return account.enabled ? account.liveState : "paused";
}

function accountHint(account: AssistantPhoneAccount) {
  // Older connectors fall back to endpoint URLs when no masked hint exists.
  return account.accountHint?.includes("://") ? "" : account.accountHint;
}

export const AssistantPhoneAccountRoster = memo(function AssistantPhoneAccountRoster({
  assistantId,
  accounts,
  activeAccountId,
  searchQuery,
  onSearchChange,
  onSelectAccount,
  focus = "accounts",
  setup,
  onSetup,
  onOpenMainSetup,
}: AssistantPhoneAccountRosterProps) {
  const editor = assistantId === "main" && onSetup ? setup : null;
  const scroller = useRef<HTMLDivElement>(null);
  const addButton = useRef<HTMLButtonElement | null>(null);
  const back = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (editor) back.current?.focus({ preventScroll: true });
    else if (addButton.current) {
      addButton.current.focus({ preventScroll: true });
      addButton.current = null;
    }
  }, [editor]);
  const addSource = (page: PhoneSourceSetup, emphasized = false) => assistantId === "main" && onSetup && (
    <PocketButton
      size="sm"
      variant={emphasized ? "soft" : "ghost"}
      className="phone-source-add"
      data-testid={`phone-add-${page}`}
      onClick={event => {
        addButton.current = event.currentTarget;
        onSetup(page);
      }}
    >
      <Plus size={15} aria-hidden />
      {page === "connection" ? "添加连接" : "添加订阅"}
    </PocketButton>
  );
  const subscriptions = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const pane = scroller.current;
    if (!pane) return;
    const target = focus === "subscriptions" ? subscriptions.current : null;
    pane.scrollTop = target ? pane.scrollTop + target.getBoundingClientRect().top - pane.getBoundingClientRect().top : 0;
  }, [assistantId, focus]);
  const own = useMemo(() => accounts.filter(a => a.assistantId === assistantId), [accounts, assistantId]);
  const allSelected = !own.some(a => a.id === activeAccountId);
  const showAccountSearch = own.length > 0 || searchQuery.trim().length > 0;
  const showAllFilter = own.length > 0 || activeAccountId !== null;
  const filtered = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return !q ? own : own.filter(a =>
      [a.displayName, a.channelLabel, accountHint(a), accountLiveStateLabelOf(accountStatus(a))]
        .some(value => value?.toLowerCase().includes(q)));
  }, [own, searchQuery]);

  return (
    <div className="ap-page rd-panel rd-matrix phone-sources">
      {editor && (
        <section className="ap-page phone-source-editor" data-testid="phone-source-setup">
          <div className="ap-page-head">
            <PocketIconButton ref={back} size="sm" aria-label="返回来源" data-testid="phone-source-setup-back" onClick={() => onSetup?.(null)}>
              <ArrowLeft size={16} />
            </PocketIconButton>
            <strong>{editor === "connection" ? "添加连接" : "添加订阅"}</strong>
          </div>
          <Suspense fallback={<p className="ap-note">正在打开…</p>}>
            {editor === "connection" ? <Connections /> : <div className="ap-page-scroll"><Subscriptions /></div>}
          </Suspense>
        </section>
      )}
      <div className="ap-page-scroll" data-testid="phone-source-hub" ref={scroller} hidden={Boolean(editor)}>
        <section data-testid="assistant-phone-account-roster" aria-label="连接">
          <SourceHeading type="accounts" count={own.length} />
          {showAccountSearch && (
            <div className="ap-roster-search">
              <Search size={14} aria-hidden="true" />
              <PocketInput
                value={searchQuery}
                onChange={e => onSearchChange(e.target.value)}
                placeholder="搜索应用、账号或状态…"
                aria-label="搜索手机应用与账号"
                data-testid="assistant-phone-account-search"
              />
            </div>
          )}
          <div className="ap-roster-list" role="group" aria-label="选择账号">
            {showAllFilter && (
              <PocketButton
                variant="ghost"
                data-testid="phone-source-all"
                aria-pressed={allSelected}
                className={`ap-roster-row rd-all-channels${allSelected ? " is-selected" : ""}`}
                onClick={() => onSelectAccount(null)}
              >
                <span className="ap-roster-all-icon" aria-hidden="true"><LayoutGrid size={16} /></span>
                <span className="ap-roster-meta">
                  <strong>全部消息</strong>
                  <small>查看此助理的消息流</small>
                </span>
              </PocketButton>
            )}
            {filtered.map(acct => {
              const state = accountStatus(acct);
              const hint = accountHint(acct);
              return (
                <PocketButton
                  variant="ghost"
                  key={acct.id}
                  data-testid={`phone-source-account-${acct.id}`}
                  aria-pressed={activeAccountId === acct.id}
                  className={`ap-roster-row${activeAccountId === acct.id ? " is-selected" : ""}`}
                  title={[acct.displayName, hint, accountLiveStateLabelOf(state)].filter(Boolean).join(" · ")}
                  onClick={() => onSelectAccount(acct.id)}
                >
                  <span className="ap-roster-brand-box">
                    {acct.avatarUrl ? (
                      <img src={acct.avatarUrl} alt="" className="ap-app-avatar-img" loading="lazy" />
                    ) : (
                      <SocialBrandIcon brand={acct.channel} size={32} />
                    )}
                  </span>
                  <span className="ap-roster-meta">
                    <strong className="truncate">{acct.displayName}</strong>
                    <small className="truncate">{acct.channelLabel}{hint && ` · ${hint}`}</small>
                  </span>
                  {acct.unreadCount > 0 && <span className="rd-count mono" aria-label={`${acct.unreadCount} 条未读`}>
                    {acct.unreadCount > 99 ? "99+" : acct.unreadCount}
                  </span>}
                  <span className={`ap-roster-state is-${state}`}>{accountLiveStateLabelOf(state)}</span>
                </PocketButton>
              );
            })}
            {!filtered.length && (
              <div className="ap-roster-empty" data-testid="phone-roster-empty">
                {own.length
                  ? "没有匹配的应用或账号"
                  : assistantId === "main"
                    ? "尚未接入消息渠道，接入飞书、微信等应用后即可在这里收发消息。"
                    : "当前协作助理暂无独立连接；外部应用连接与订阅统一由主助理管理。"}
              </div>
            )}
          </div>
          {addSource("connection", own.length === 0)}
          {assistantId !== "main" && own.length === 0 && onOpenMainSetup && (
            <PocketButton
              size="sm"
              variant="soft"
              className="phone-source-add"
              data-testid="phone-source-open-main-setup"
              onClick={onOpenMainSetup}
            >
              <Plus size={15} aria-hidden />
              前往主助理手机接入
            </PocketButton>
          )}
        </section>
        {assistantId === "main" && (
          <section ref={subscriptions} data-testid="assistant-phone-subscriptions" aria-label="消息订阅">
            <SubscriptionList />
            {addSource("subscription")}
          </section>
        )}
      </div>
    </div>
  );
});

export interface AssistantPhoneThreadRouteBarProps {
  channel: AssistantPhoneChannel;
  platform: string;
  accountName?: string;
  replyAs?: string;
  accountAvatarUrl?: string;
}

export const AssistantPhoneThreadRouteBar = memo(function AssistantPhoneThreadRouteBar({
  channel,
  platform,
  accountName,
  replyAs,
  accountAvatarUrl,
}: AssistantPhoneThreadRouteBarProps) {
  return (
    <div className="ap-route-bar" data-testid="assistant-phone-route-bar">
      <span className="ap-route-acct">
        {accountAvatarUrl ? (
          <img src={accountAvatarUrl} alt="" className="ap-route-avatar" loading="lazy" />
        ) : (
          <SocialBrandIcon brand={channel} size={14} style={{ borderRadius: 4 }} />
        )}
        <span>
          <bdi>{platform}</bdi> · {accountName ? <>账号：<bdi>{accountName}</bdi></> : "账号待确认"}
        </span>
      </span>
      <span className="ap-route-target">{replyAs ? <>代<bdi>{replyAs}</bdi>回复</> : "只读"}</span>
    </div>
  );
});

export interface AssistantPhoneAttachmentGridProps {
  attachments: readonly AssistantPhoneAttachment[];
  onPreviewImage: (src: string, alt: string) => void;
}

export const AssistantPhoneAttachmentGrid = memo(function AssistantPhoneAttachmentGrid({
  attachments,
  onPreviewImage,
}: AssistantPhoneAttachmentGridProps) {
  if (attachments.length === 0) return null;
  return (
    <div className="ap-att-grid" data-testid="assistant-phone-attachments">
      {attachments.map((att) => {
        const src = att.thumbnailUrl || att.dataUrl || att.url;
        const fullSrc = att.dataUrl || att.url || att.thumbnailUrl;
        if (att.kind === "image" && src) {
          const ratio = att.width && att.height ? `${att.width} / ${att.height}` : "4 / 3";
          return (
            <PocketButton variant="ghost"
              key={att.id}
              type="button"
              className="ap-att-img-btn"
              style={{ aspectRatio: ratio }}
              aria-label={`查看原图 ${att.name || "图片"}`}
              data-testid={`assistant-phone-img-${att.id}`}
              onClick={() => onPreviewImage(fullSrc || src, att.name || "会话图片")}
            >
              <img src={src} alt={att.name || "会话图片"} loading="lazy" className="ap-att-img" />
              <ZoomIn size={14} aria-hidden />
            </PocketButton>
          );
        }
        return (
          <div key={att.id} className="ap-att-file">
            <FileText size={13} aria-hidden="true" />
            <span className="truncate">{att.name || "附件"}</span>
          </div>
        );
      })}
    </div>
  );
});

export const AssistantPhoneImageLightbox = memo(function AssistantPhoneImageLightbox({
  image,
  onClose,
}: {
  image: { src: string; alt: string };
  onClose: () => void;
}) {
  return (
    <section className="ap-page rd-panel" data-testid="phone-image-preview">
      <div className="ap-page-head">
        <PocketIconButton size="sm" aria-label="返回会话" data-testid="phone-image-back" onClick={onClose}>
          <ArrowLeft size={16} />
        </PocketIconButton>
        <strong className="truncate">{image.alt || "图片预览"}</strong>
      </div>
      <div className="ap-lightbox-body">
        <img src={image.src} alt={image.alt} className="ap-lightbox-img" />
      </div>
    </section>
  );
});
