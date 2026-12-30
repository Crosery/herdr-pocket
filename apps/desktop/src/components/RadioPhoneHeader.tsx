import { useId, useLayoutEffect, useRef, useState } from "react";
import { ArrowLeft, AudioLines, Check, ChevronDown, NotebookPen, Palette, PanelLeftClose, UserRound } from "lucide-react";
import type { AssistantPhoneIdentityOption } from "../lib/assistantPhoneState";
import { resumePhoneInbox } from "../lib/phoneNavigation";
import { PocketButton, PocketIconButton } from "./PocketUI";

export function RadioPhoneHeader({
  assistant,
  options,
  unreadById,
  avatar,
  live,
  online,
  accounts,
  skinName,
  canReturn,
  switching,
  onSwitch,
  onBack,
  onMemo,
  onDress,
  onClose,
}: {
  assistant: AssistantPhoneIdentityOption;
  options: readonly AssistantPhoneIdentityOption[];
  unreadById: Readonly<Record<string,number>>;
  avatar?: string;
  live: string;
  online: number;
  accounts: number;
  skinName: string;
  canReturn: boolean;
  switching: boolean;
  onSwitch: (open: boolean) => void;
  onBack: () => void;
  onMemo?: () => void;
  onDress?: () => void;
  onClose: () => void;
}) {
  const [failed, setFailed] = useState<string>();
  const chooserId = useId();
  const owner = useRef<HTMLDivElement>(null);
  const choices = useRef<HTMLElement>(null);
  const wasSwitching = useRef(false);
  useLayoutEffect(() => {
    if (switching) {
      const active = choices.current?.querySelector<HTMLButtonElement>('[aria-pressed="true"]');
      active?.focus({ preventScroll: true });
      active?.scrollIntoView({ block: "nearest" });
    } else if (wasSwitching.current) {
      owner.current?.querySelector("button")?.focus({ preventScroll: true });
    }
    wasSwitching.current = switching;
  }, [switching]);
  const src = avatar || assistant.avatarSrc;
  const portrait = (
    <span className="ap-cover ap-head-avatar" data-testid="assistant-phone-cover" aria-hidden="true">
      {src && src !== failed ? (
        <img src={src} onError={() => setFailed(src)} alt="" draggable={false} />
      ) : (
        <UserRound size={16} />
      )}
    </span>
  );
  const status = live || (online ? online + " 个应用在线" : accounts ? accounts + " 个应用待连接" : "未接入应用");
  return (
    <>
      <header className="ap-receiver ap-head">
        {(switching || canReturn) && (
          <PocketIconButton
            size="sm"
            aria-label={switching ? "返回手机" : "返回原位"}
            data-testid={switching ? "phone-switch-back" : "phone-command-back"}
            onClick={switching ? () => onSwitch(false) : onBack}
          >
            <ArrowLeft size={16} />
          </PocketIconButton>
        )}
        <div className="ap-head-owner" ref={owner} title={assistant.name}>
          {options.length > 1 ? (
            <PocketButton
              size="sm"
              variant="ghost"
              className="ap-asst-select"
              aria-label={`切换查看哪位助理的手机，当前${assistant.name}`}
              aria-expanded={switching}
              aria-controls={switching ? chooserId : undefined}
              data-testid="phone-switch-trigger"
              onClick={() => onSwitch(!switching)}
            >
              {portrait}
              <span className="ap-head-title truncate">{assistant.name}</span>
              <ChevronDown size={13} aria-hidden />
            </PocketButton>
          ) : (
            <>
              {portrait}
              <span className="ap-head-title truncate">{assistant.name}</span>
            </>
          )}
        </div>
        {Boolean(live || accounts) && <div className={"ap-island" + (live ? " is-expanded" : "")} data-testid="assistant-phone-island">
          <span
            className="ap-conn-line"
            data-online={online > 0}
            data-testid="assistant-phone-conn-status"
            role="status"
            title={status}
            aria-label={status}
          >
            {live ? <AudioLines size={13} aria-hidden /> : <i aria-hidden />}
            <span className="truncate">{live || (online ? "在线 " + online : accounts ? "待连接" : "未接入")}</span>
          </span>
        </div>}
        {onMemo && !switching && (
          <PocketIconButton
            size="sm"
            aria-label="备忘录"
            title="备忘录"
            data-testid="phone-open-memo-entry"
            onClick={onMemo}
          >
            <NotebookPen size={16} />
          </PocketIconButton>
        )}
        {onDress && !switching && (
          <PocketIconButton
            size="sm"
            aria-label="外观设置"
            title={"外观：" + skinName}
            data-testid="assistant-phone-skin-btn"
            onClick={onDress}
          >
            <Palette size={16} />
          </PocketIconButton>
        )}
        <PocketIconButton
          size="sm"
          aria-label="收起助理的手机"
          title="收起手机（Esc）"
          data-testid="assistant-phone-collapse-btn"
          onClick={onClose}
        >
          <PanelLeftClose size={16} />
        </PocketIconButton>
      </header>
      {switching && (
        <section id={chooserId} ref={choices} className="ap-page rd-panel ap-identities" data-testid="phone-switch-page" aria-label="切换助理">
          <div className="ap-page-scroll">
            {options.map(option => {
              const current = assistant.id === option.id;
              const unread = unreadById[option.id] ?? 0;
              const sharedName = options.some(o => o.id !== option.id && o.name.trim() === option.name.trim());
              const subtitle = sharedName ? (option.id === "main" ? "主助理" : option.id + " · " + option.roleLabel) : option.roleLabel;
              return (
                <PocketButton
                  key={option.id}
                  className="ap-identity"
                  variant="ghost"
                  aria-pressed={current}
                  data-testid={`phone-switch-to-${option.id}`}
                  onClick={() => {
                    onSwitch(false);
                    if (!current) resumePhoneInbox(option.id);
                  }}
                >
                  <span className="ap-head-avatar" aria-hidden="true">
                    {option.avatarSrc ? <img src={option.avatarSrc} alt="" /> : <UserRound size={16} />}
                  </span>
                  <span className="ap-identity-label">
                    <strong className="truncate">{option.name}</strong>
                    <span className="truncate" title={subtitle}>{subtitle}</span>
                  </span>
                  {unread > 0 && <span className="ap-identity-unread num" aria-label={unread + " 条未读"}>
                    {unread > 99 ? "99+" : unread}
                  </span>}
                  {current && <Check size={16} aria-hidden="true" />}
                </PocketButton>
              );
            })}
          </div>
        </section>
      )}
    </>
  );
}
