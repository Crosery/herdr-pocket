import { useState } from "react";
import { ArrowLeft, AudioLines, Palette, PanelLeftClose, UserRound } from "lucide-react";
import type { AssistantPhoneIdentityOption } from "../lib/assistantPhoneState";
import { openPhone } from "../lib/phoneNavigation";
import { PocketIconButton, PocketSelect } from "./PocketUI";

export function RadioPhoneHeader({
  assistant,
  options,
  avatar,
  live,
  online,
  accounts,
  skinName,
  canReturn,
  onBack,
  onDress,
  onClose,
}: {
  assistant: AssistantPhoneIdentityOption;
  options: readonly AssistantPhoneIdentityOption[];
  avatar?: string;
  live: string;
  online: number;
  accounts: number;
  skinName: string;
  canReturn: boolean;
  onBack: () => void;
  onDress?: () => void;
  onClose: () => void;
}) {
  const [failed, setFailed] = useState<string>();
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
    <header className="ap-receiver ap-head">
      {canReturn && (
        <PocketIconButton
          size="sm"
          title="返回原位"
          aria-label="返回原位"
          data-testid="phone-command-back"
          onClick={onBack}
        >
          <ArrowLeft size={16} />
        </PocketIconButton>
      )}
      <div className="ap-head-owner" title={assistant.name}>
        {options.length > 1 ? (
          <PocketSelect
            size="sm"
            ariaLabel="切换查看哪位助理的手机"
            className="ap-asst-select"
            prefixIcon={portrait}
            value={assistant.id}
            onValueChange={(id) => openPhone("messages", id)}
            options={options.map((a) => ({ value: a.id, label: a.name }))}
          />
        ) : (
          <>
            {portrait}
            <span className="ap-head-title truncate">{assistant.name}</span>
          </>
        )}
      </div>
      <div className={"ap-island" + (live ? " is-expanded" : "")} data-testid="assistant-phone-island">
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
      </div>
      {onDress && (
        <PocketIconButton
          size="sm"
          aria-label="更换手机皮肤"
          title={"手机皮肤：" + skinName}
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
  );
}
