import { useCallback, useEffect, useRef, useState } from "react";
import { parseViewerInviteUrl, type PairResponse, type ViewerInvite } from "@herdr-pocket/protocol";
import { isH5Web } from "../lib/bridge";
import { completePairing } from "../lib/relay";
import { PocketButton, PocketModal, useToast } from "./PocketUI";

interface Pending extends ViewerInvite {
  via: "qr" | "link";
  phase: "waiting" | "confirm" | "pairing";
}

interface Options {
  ready: boolean;
  hasIdentity: boolean;
  onPaired: (server: string, response: PairResponse) => void;
  onError: (message: string | null) => void;
}

/** An incoming URL may arrive before session restoration. Never redeem it ahead of restoration. */
export function useViewerInvites({ ready, hasIdentity, onPaired, onError }: Options) {
  const toast = useToast();
  const [pending, setPending] = useState<Pending | null>(null);
  const inFlight = useRef(false);
  const receive = useCallback((raw: string, via: Pending["via"] = "link") => {
    const invite = parseViewerInviteUrl(raw);
    if (!invite) return false;
    // Native delivery may replay the same URL via both an event and a startup queue.
    setPending(current => current ?? { ...invite, via, phase: "waiting" });
    return true;
  }, []);

  useEffect(() => {
    if (!isH5Web()) return;
    const consume = () => {
      const url = new URL(window.location.href);
      const hash = new URLSearchParams(url.hash.slice(1));
      if (!url.searchParams.has("pair") && !hash.has("pair")) return;
      const raw = url.href;
      // Scrub before any async work; a refresh, history entry or error must not replay the code.
      url.searchParams.delete("pair");
      if (hash.has("pair")) {
        hash.delete("pair");
        url.hash = hash.toString();
      }
      window.history.replaceState(window.history.state, "", url.href);
      if (!receive(raw, "qr")) toast("邀请地址无效，请重新获取", true);
    };
    consume();
    window.addEventListener("hashchange", consume);
    return () => window.removeEventListener("hashchange", consume);
  }, [receive, toast]);

  const connect = useCallback(async (request: Pending) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setPending({ ...request, phase: "pairing" });
    try {
      const response = await completePairing(request.server, request.code, undefined, request.via);
      onError(null);
      onPaired(request.server, response);
      toast("服务已连接");
    } catch {
      // Neither relay errors nor URLs containing the one-time code belong in visible feedback.
      const message = "邀请未能连接，请检查网络或获取新的邀请";
      if (!hasIdentity) onError(message);
      toast(message, true);
    } finally {
      inFlight.current = false;
      setPending(null);
    }
  }, [hasIdentity, onError, onPaired, toast]);

  useEffect(() => {
    if (!ready || pending?.phase !== "waiting") return;
    if (hasIdentity) setPending({ ...pending, phase: "confirm" });
    else void connect(pending);
  }, [ready, hasIdentity, pending, connect]);

  const confirm = pending?.phase === "confirm";
  const cancel = () => { if (confirm && !inFlight.current) setPending(null); };
  const dialog = ready && pending ? (
    <PocketModal open hideHeader={!confirm} title={confirm ? "要更换当前连接吗？" : "正在连接工作台"}
      onOpenChange={open => { if (!open) cancel(); }} width={420}>
      {confirm ? (
        <div className="stack">
          <p>接受邀请会替换此设备的现有连接。请确认你信任以下地址：</p>
          <div className="mono" dir="ltr" style={{ overflowWrap: "anywhere" }}>{pending.server}</div>
          <div className="row wrap" style={{ justifyContent: "flex-end" }}>
            <PocketButton variant="ghost" data-testid="viewer-invite-cancel" onClick={cancel}>保留当前连接</PocketButton>
            <PocketButton data-testid="viewer-invite-accept" onClick={() => void connect(pending)}>接受邀请</PocketButton>
          </div>
        </div>
      ) : <div role="status">正在验证一次性邀请…</div>}
    </PocketModal>
  ) : null;
  return { receive, dialog };
}
