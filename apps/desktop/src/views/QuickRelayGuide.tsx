import { useEffect, useRef, useState } from "react";
import { pairLink, parseViewerInviteUrl, type PairResponse } from "@herdr-pocket/protocol";
import { PocketButton } from "../components/PocketUI";
import { completePairing } from "../lib/relay";
import { settingsStore } from "../lib/store";
import { invoke, isTauri } from "../lib/tauriCore";

type Action = "check" | "start" | "stop";
type Status = "ready" | "started" | "stopped" | "unavailable" | "occupied" | "running";
type Result = { status: Status; link?: string };

// Only the canonical first invitation of our temporary tunnel can be redeemed
// automatically. Other servers require the user's explicit invitation flow.
function firstInvitation(link?: string) {
  const invite = typeof link === "string" && parseViewerInviteUrl(link);
  if (!invite || !/^https:\/\/[a-z0-9]+(?:-[a-z0-9]+)*\.trycloudflare\.com$/.test(invite.server)) return null;
  return pairLink(invite.server, invite.code) === link ? invite : null;
}

export function QuickRelayGuide({ onContinue, onOfficial, onPaired }: {
  onContinue: () => void;
  onOfficial?: () => void;
  onPaired: (response: PairResponse) => void;
}) {
  const [status, setStatus] = useState<Status>("unavailable");
  const [busy, setBusy] = useState<Action | null>(() => isTauri() ? "check" : null);
  const [error, setError] = useState("");
  const live = useRef(false);
  const lock = useRef(false);
  const checkedOnce = useRef(false);
  const running = status === "started" || status === "running";
  const canStart = running || status === "ready" || status === "stopped";

  async function run(action: Action) {
    if (lock.current) return;
    lock.current = true;
    setBusy(action);
    setError("");
    const { server, deviceId } = settingsStore.get();
    const current = () => live.current && settingsStore.get().server === server && settingsStore.get().deviceId === deviceId;
    try {
      const result = isTauri() ? await invoke<Result>("quick_workspace", { action }) : null;
      if (!current()) return;
      setStatus(result?.status ?? "unavailable");
      if (action !== "start") return;
      if (result?.status === "running") {
        setError("工作台已启动。请在已连接的设备上获取邀请，再用邀请加入。");
        return;
      }
      if (result?.status !== "started") return;
      const invite = firstInvitation(result.link);
      if (!invite) {
        setError("工作台已启动，但还没收到有效邀请。请重试连接。");
        return;
      }
      try {
        const paired = await completePairing(invite.server, invite.code, undefined, "link", current);
        if (live.current) onPaired(paired);
      } catch {
        if (live.current) setError("还没连上工作台。请检查网络后重试，或使用已有设备的邀请。");
      }
    } catch {
      if (!current()) return;
      // A timed-out launch can leave a running project. Re-check ownership
      // before offering to stop it; never stop an unrelated installation.
      if (action === "start") {
        const state = await invoke<Result>("quick_workspace", { action: "check" }).catch(() => null);
        if (current() && state) setStatus(state.status);
      }
      if (current()) setError(action === "stop" ? "没能确认已停止，请检查 Docker 后重试。"
        : action === "check" ? "暂时无法检查这台电脑。"
        : "暂时无法连接。如果工作台已有设备，请从那台设备获取邀请。");
    } finally {
      lock.current = false;
      if (live.current) setBusy(null);
    }
  }

  useEffect(() => {
    live.current = true;
    if (isTauri() && !checkedOnce.current) {
      checkedOnce.current = true;
      void run("check");
    }
    return () => { live.current = false; };
  }, []);

  const checking = busy === "check";
  const pending = busy === "start" || busy === "stop";
  const description = checking ? "正在检查这台电脑…"
    : running ? "临时公网连接已开启。停止后，其他设备也会断开，工作台数据会保留。"
    : canStart ? "使用 Docker 和 Cloudflare 开通临时公网地址。退出应用后服务仍会运行，可在 Docker 中停止。重启后地址会变。"
    : status === "occupied" ? "检测到已有服务，不会覆盖它。请从已连接的设备获取邀请。"
    : isTauri() ? "自建需要先打开 Docker。也可以直接使用已有工作台。"
    : "请在电脑客户端中创建。已有工作台？用手机扫码或粘贴邀请地址就能加入。";
  return (
    <section className="wf-quick" data-testid="onboarding-quick-setup">
      <h2 className="wf-title">{running ? "连接这台电脑的工作台" : "在这台电脑上创建工作台"}</h2>
      <p role="status">{description}</p>
      {error && <p role="alert" className="wf-entry-error">{error}</p>}
      <div className="wf-actions">
        {!checking && canStart && (
          <PocketButton size="lg" variant="primary" data-testid="onboarding-quick-create" disabled={pending}
            onClick={() => void run("start")}>
            {busy === "start" ? "正在启动并连接…" : running ? "重新连接" : status === "stopped" ? "启动并连接" : "创建并连接"}
          </PocketButton>
        )}
        {!checking && !canStart && onOfficial && (
          <PocketButton size="lg" variant="primary" data-testid="onboarding-quick-official"
            onClick={onOfficial}>登录官方服务</PocketButton>
        )}
        <PocketButton variant={canStart || onOfficial ? "ghost" : "soft"} size="lg"
          data-testid="onboarding-quick-continue" disabled={pending} onClick={onContinue}>用邀请加入</PocketButton>
        {running && <PocketButton variant="ghost" data-testid="onboarding-quick-stop" disabled={pending}
          onClick={() => void run("stop")}>{busy === "stop" ? "正在停止…" : "停止工作台"}</PocketButton>}
        {!checking && !canStart && isTauri() && <PocketButton variant="ghost" data-testid="onboarding-quick-check"
          onClick={() => void run("check")}>重新检查</PocketButton>}
      </div>
    </section>
  );
}
