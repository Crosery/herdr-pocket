import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { ArrowLeft, AudioLines, Check, ChevronDown, PanelLeftClose, ShieldCheck, UserRound } from "lucide-react";
import type { AssistantPhoneIdentityOption } from "../lib/assistantPhoneState";
import { resumePhoneInbox } from "../lib/phoneNavigation";
import { PocketButton, PocketIconButton } from "./PocketUI";

function formatStatusClock(date: Date): string {
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

export function RadioPhoneHeader({
  assistant,
  options,
  unreadById,
  avatar,
  live,
  online,
  accounts,
  e2eeReady = false,
  canReturn,
  switching,
  onSwitch,
  onBack,
  onIslandClick,
  onClose,
}: {
  assistant: AssistantPhoneIdentityOption;
  options: readonly AssistantPhoneIdentityOption[];
  unreadById: Readonly<Record<string, number>>;
  avatar?: string;
  live: string;
  online: number;
  accounts: number;
  skinName?: string;
  e2eeReady?: boolean;
  canReturn: boolean;
  switching: boolean;
  onSwitch: (open: boolean) => void;
  onBack: () => void;
  onMemo?: () => void;
  onDress?: () => void;
  onIslandClick?: () => void;
  onClose: () => void;
}) {
  const [failed, setFailed] = useState<string>();
  const [clock, setClock] = useState(() => formatStatusClock(new Date()));
  const chooserId = useId();
  const islandHost = useRef<HTMLDivElement>(null);
  const choices = useRef<HTMLElement>(null);
  const wasSwitching = useRef(false);

  useEffect(() => {
    const timer = window.setInterval(() => {
      setClock(formatStatusClock(new Date()));
    }, 30_000);
    return () => window.clearInterval(timer);
  }, []);

  useLayoutEffect(() => {
    if (switching) {
      const active = choices.current?.querySelector<HTMLButtonElement>('[aria-pressed="true"]');
      active?.focus({ preventScroll: true });
      active?.scrollIntoView({ block: "nearest" });
    } else if (wasSwitching.current) {
      islandHost.current?.querySelector("button")?.focus({ preventScroll: true });
    }
    wasSwitching.current = switching;
  }, [switching]);

  const src = avatar || assistant.avatarSrc;
  const portrait = (
    <span className="ap-cover ap-head-avatar" data-testid="assistant-phone-cover" aria-hidden="true">
      {src && src !== failed ? (
        <img src={src} onError={() => setFailed(src)} alt="" draggable={false} />
      ) : (
        <UserRound size={12} />
      )}
    </span>
  );
  const statusAria = live
    || (online ? `${online} 个应用在线` : accounts ? `${accounts} 个应用待连接` : `${assistant.name} 就绪`);
  const islandBadge = live || (online > 0 ? `${online}` : "");
  const isOnline = online > 0 || Boolean(live);

  return (
    <>
      <header className="ap-receiver ap-head ap-os-statusbar" data-testid="assistant-phone-statusbar">
        {/* Left zone: strictly clock OR back button (zero identity crowding) */}
        <div className="ap-os-sb-left">
          {switching || canReturn ? (
            <PocketIconButton
              size="sm"
              aria-label={switching ? "返回手机" : "返回上一页"}
              data-testid={switching ? "phone-switch-back" : "phone-command-back"}
              onClick={switching ? () => onSwitch(false) : onBack}
            >
              <ArrowLeft size={15} />
            </PocketIconButton>
          ) : (
            <time className="ap-os-clock mono" data-testid="assistant-phone-clock">
              {clock}
            </time>
          )}
        </div>

        {/* Center zone: interactive Dynamic Island housing full assistant identity & live status */}
        <div className="ap-os-sb-center" ref={islandHost} title={`${assistant.name} · ${statusAria}`}>
          {options.length > 1 ? (
            <div
              className={`ap-island ap-os-island is-switcher${live ? " is-expanded" : ""}`}
              data-testid="assistant-phone-island"
            >
              <PocketButton
                size="sm"
                variant="ghost"
                className="ap-asst-select ap-os-island-trigger"
                aria-label={`切换查看哪位助理的手机，当前${assistant.name}`}
                aria-expanded={switching}
                aria-controls={switching ? chooserId : undefined}
                data-testid="phone-switch-trigger"
                onClick={() => onSwitch(!switching)}
              >
                {portrait}
                <span className="ap-head-title truncate">{assistant.name}</span>
                <span
                  className="ap-conn-line ap-island-status"
                  data-online={isOnline}
                  data-testid="assistant-phone-conn-status"
                  role="status"
                  title={statusAria}
                  aria-label={statusAria}
                >
                  {live ? <AudioLines size={11} aria-hidden /> : <i aria-hidden />}
                  {islandBadge ? <span className="ap-island-count truncate">{islandBadge}</span> : null}
                </span>
                <ChevronDown size={11} className="ap-island-chev" aria-hidden />
              </PocketButton>
            </div>
          ) : (
            <div
              className={`ap-island ap-os-island${live ? " is-expanded" : ""}${onIslandClick ? " is-clickable" : ""}`}
              data-testid="assistant-phone-island"
              role={onIslandClick ? "button" : undefined}
              tabIndex={onIslandClick ? 0 : undefined}
              onClick={onIslandClick}
              onKeyDown={
                onIslandClick
                  ? (e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        onIslandClick();
                      }
                    }
                  : undefined
              }
            >
              <span className="ap-head-owner ap-os-island-owner">
                {portrait}
                <span className="ap-head-title truncate">{assistant.name}</span>
                <span
                  className="ap-conn-line ap-island-status"
                  data-online={isOnline}
                  data-testid="assistant-phone-conn-status"
                  role="status"
                  title={statusAria}
                  aria-label={statusAria}
                >
                  {live ? <AudioLines size={11} aria-hidden /> : <i aria-hidden />}
                  {live ? (
                    <span className="ap-island-count truncate">{live}</span>
                  ) : online > 0 ? (
                    <span className="ap-island-count mono">{online} 在线</span>
                  ) : null}
                </span>
              </span>
            </div>
          )}
        </div>

        {/* Right zone: E2EE status micro-icon & collapse */}
        <div className="ap-os-sb-right">
          {e2eeReady ? (
            <span
              className="ap-os-e2ee-dot"
              title="端到端加密已就绪"
              aria-label="端到端加密已就绪"
              data-testid="assistant-phone-e2ee-shield"
            >
              <ShieldCheck size={13} aria-hidden="true" />
            </span>
          ) : null}
          <PocketIconButton
            size="sm"
            aria-label="收起助理的手机"
            title="收起手机（Esc）"
            data-testid="assistant-phone-collapse-btn"
            onClick={onClose}
          >
            <PanelLeftClose size={15} />
          </PocketIconButton>
        </div>
      </header>

      {switching && (
        <section
          id={chooserId}
          ref={choices}
          className="ap-page rd-panel ap-identities"
          data-testid="phone-switch-page"
          aria-label="切换助理"
        >
          <header className="ap-switch-head">
            <h2>切换助理手机</h2>
            <small>每位助理拥有独立消息与外观</small>
          </header>
          <div className="ap-page-scroll">
            {options.map((option) => {
              const current = assistant.id === option.id;
              const unread = unreadById[option.id] ?? 0;
              const sharedName = options.some(
                (o) => o.id !== option.id && o.name.trim() === option.name.trim(),
              );
              const subtitle = sharedName
                ? option.id === "main"
                  ? "主助理"
                  : `${option.id} · ${option.roleLabel}`
                : option.roleLabel;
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
                    <span className="truncate" title={subtitle}>
                      {subtitle}
                    </span>
                  </span>
                  {unread > 0 && (
                    <span className="ap-identity-unread num" aria-label={`${unread} 条未读`}>
                      {unread > 99 ? "99+" : unread}
                    </span>
                  )}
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
