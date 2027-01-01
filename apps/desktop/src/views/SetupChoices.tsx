import {
  ArrowRight, Check, Cloud, KeyRound, Laptop, Link2, Monitor, Server,
  Smartphone, SquareTerminal, type LucideIcon,
} from "lucide-react";
import { PocketButton } from "../components/PocketUI";

type Option = "official" | "self" | "quick" | "relay";
type Choice = {
  to: Option;
  id: string;
  label: string;
  purpose: string;
  graphic: [LucideIcon, LucideIcon, LucideIcon];
};

const account: Choice = {
  to: "official", id: "onboarding-official-btn", label: "登录官方服务",
  purpose: "用已有账号登录，无需搭建服务器。",
  graphic: [Laptop, Cloud, Smartphone],
};
const own: Choice = {
  to: "self", id: "onboarding-connect-relay-btn", label: "使用自己的服务器",
  purpose: "自己部署，或加入已有的工作台。",
  graphic: [Monitor, Server, KeyRound],
};
const initialize: Choice = {
  to: "quick", id: "onboarding-quick-start", label: "快速初始化",
  purpose: "用 Docker 启动临时公网通道。",
  graphic: [SquareTerminal, Server, Cloud],
};
const join: Choice = {
  to: "relay", id: "onboarding-existing", label: "加入已有工作台",
  purpose: "使用邀请链接或配对码，不用重新部署。",
  graphic: [KeyRound, Link2, Laptop],
};

function ChoiceDiagram({ graphic: [From, Via, To] }: Pick<Choice, "graphic">) {
  return (
    <span className="wf-diagram" aria-hidden="true">
      <span><From /></span>
      <i />
      <span className="wf-diagram-hub"><Via /></span>
      <i />
      <span><To /></span>
    </span>
  );
}

export function SetupChoices({ official, initialError, go }: {
  official: boolean;
  initialError?: string | null;
  go: (entry: Option) => void;
}) {
  const choices = official ? [account, own] : [initialize, join];
  return (
    <section className="wf-choices" data-testid="onboarding-hero">
      <h2 className="wf-title">{official ? "选择连接方式" : "接入自己的服务器"}</h2>
      <p className="wf-sub">{official
        ? "在电脑上安排任务，离开时用手机继续。"
        : "首次使用可以快速搭建。已经有邀请？直接加入就好。"}</p>
      {initialError && <p className="wf-entry-error" role="alert">上次连接未能恢复，请重新连接。</p>}
      <div className="wf-options">
        {choices.map(({ to, id, label, purpose, graphic }) => (
          <PocketButton key={to} variant="ghost" data-testid={id} className="wf-option" onClick={() => go(to)}>
            <ChoiceDiagram graphic={graphic} />
            <span className="wf-choice-caption">
              <span className="wf-choice-line">
                <strong>{label}</strong>
                {to === "official" && <span className="wf-recommend"><Check size={12} />推荐</span>}
              </span>
              <span className="wf-purpose">{purpose}</span>
            </span>
            <ArrowRight aria-hidden />
          </PocketButton>
        ))}
      </div>
    </section>
  );
}
