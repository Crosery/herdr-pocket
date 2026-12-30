import * as React from "react";
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentType } from "react";
const useSafeLayoutEffect = React.useLayoutEffect ?? useEffect;
import type { Agent, Device, PortalItem, RpcParams, RpcResult } from "@herdr-pocket/protocol";
import {
  openMobileRemoteLink,
  resolveMobileRemoteLink,
  sourceFailureMessage,
  watchMobileRemoteSource,
} from "./mobileRemoteLinkRouter.ts";

export interface MobileRemoteLinksDeps {
  call: <M extends "portal.open" | "portal.list">(host: string, method: M, params: RpcParams<M>) => Promise<RpcResult<M>>;
  getDirectTransportInfo?: (hostId: string) => { isDirect: boolean };
  useLive: {
    getState: () => {
      self?: { id: string } | null;
      link: string;
      devices: Record<string, Device | undefined>;
      agents: Record<string, Agent[] | undefined>;
      direct?: Record<string, unknown>;
    };
    subscribe?: (listener: () => void) => () => void;
  };
  useSettings: {
    <T>(selector: (s: { server: string | null; deviceId: string | null; confirmBrowserLinks: boolean }) => T): T;
    getState: () => { server: string | null; deviceId: string | null; confirmBrowserLinks: boolean };
    subscribe?: (listener: () => void) => () => void;
  };
}

type PocketDialogComponent = ComponentType<{
  visible: boolean;
  onDismiss: () => void;
  title: string;
  body?: string;
  actions: Array<{ label: string; onPress: () => void }>;
}>;

let cachedPocketDialog: PocketDialogComponent | null = null;
let pocketDialogLoader: Promise<PocketDialogComponent> | null = null;

function ensurePocketDialog(): Promise<PocketDialogComponent> {
  if (cachedPocketDialog) return Promise.resolve(cachedPocketDialog);
  if (!pocketDialogLoader) {
    pocketDialogLoader = import("../components/pocket").then((mod) => {
      cachedPocketDialog = mod.PocketDialog as unknown as PocketDialogComponent;
      return cachedPocketDialog;
    });
  }
  return pocketDialogLoader;
}

type PortalModalComponent = ComponentType<{
  visible: boolean;
  agent: Agent;
  items: PortalItem[];
  initialItem: PortalItem;
  onDismiss: () => void;
  onChanged: () => void;
  initialNotice?: string;
}>;

type LinkPanel = {
  scope: object;
  raw: string;
  content:
    | { kind: "ask" | "pending" }
    | { kind: "failed"; message: string; copyNote?: string }
    | { kind: "browser"; item: PortalItem; items: PortalItem[]; valid: () => boolean; modal: PortalModalComponent };
};

/**
 * React hook binding remote-link navigation to the current live agent/source identity.
 * Keeps `mobileRemoteLinkRouter.ts` 100% pure (zero React/RN imports) and avoids CJS `require()`.
 */
export function useMobileRemoteLinks(
  agent: Agent,
  active: boolean,
  context: string,
  deps: MobileRemoteLinksDeps,
) {
  const { call, getDirectTransportInfo, useLive, useSettings } = deps;
  const { key, deviceId, sessionKey, sessionClearedAt, programPid } = agent;
  const server = useSettings((s) => s.server);
  const viewer = useSettings((s) => s.deviceId);
  const ask = useSettings((s) => s.confirmBrowserLinks);
  const mediaScope = JSON.stringify([server, viewer, deviceId, key, context]);
  const scope = useMemo(
    () => ({ active, context, server, viewer, deviceId, key, sessionKey, sessionClearedAt, programPid }),
    [active, context, server, viewer, deviceId, key, sessionKey, sessionClearedAt, programPid],
  );
  const live = useRef<{ scope: typeof scope; guard: ReturnType<typeof watchMobileRemoteSource> } | null>(null);
  const pending = useRef<object | null>(null);
  const [panel, setPanel] = useState<LinkPanel | null>(null);
  const [dialogComp, setDialogComp] = useState<PocketDialogComponent | null>(() => cachedPocketDialog);
  const dismiss = useCallback(() => {
    pending.current = null;
    setPanel(null);
  }, []);
  useSafeLayoutEffect(() => {
    if (!scope.active || typeof useLive?.getState !== "function" || typeof useSettings?.getState !== "function") return;
    const guard = watchMobileRemoteSource(
      scope,
      () => {
        const state = useLive.getState();
        const settings = useSettings.getState();
        const host = state.devices?.[deviceId];
        const direct =
          !!state.direct?.[deviceId] &&
          ((state.link === "online" && host?.online) || (getDirectTransportInfo?.(deviceId)?.isDirect ?? false));
        const currentAgent = Object.values(state.agents ?? {}).flat().find((a) => a?.key === key);
        return {
          server: settings.server,
          viewer: settings.deviceId,
          self: state.self?.id,
          link: state.link,
          host,
          agent: currentAgent,
          direct,
        };
      },
      (changed) => {
        const offLive = useLive.subscribe?.(changed);
        const offSettings = useSettings.subscribe?.(changed);
        return () => {
          offLive?.();
          offSettings?.();
        };
      },
      (code) => {
        pending.current = null;
        setPanel((prev) =>
          prev?.scope !== scope ? prev : { ...prev, content: { kind: "failed", message: sourceFailureMessage({ code }) } },
        );
      },
    );
    live.current = { scope, guard };
    return () => {
      guard.close();
      live.current = null;
      pending.current = null;
    };
  }, [scope, deviceId, key, getDirectTransportInfo, useLive, useSettings]);
  const current = useCallback(
    () =>
      live.current?.scope === scope &&
      scope.active &&
      typeof useSettings?.getState === "function" &&
      useSettings.getState().server === server &&
      useSettings.getState().deviceId === viewer,
    [scope, server, viewer, useSettings],
  );
  const request = useCallback(
    (raw: string, confirmed = false): boolean => {
      const link = resolveMobileRemoteLink(raw);
      if (link.kind === "other") return true;
      if (!current() || pending.current || !live.current) return false;
      const claim = live.current.guard.claim();
      if (claim.reason) {
        setPanel({ scope, raw, content: { kind: "failed", message: sourceFailureMessage({ code: claim.reason }) } });
        return false;
      }
      if (link.kind === "browser" && ask && !confirmed) {
        setPanel({ scope, raw, content: { kind: "ask" } });
        return false;
      }
      const attempt = {};
      pending.current = attempt;
      setPanel({ scope, raw, content: { kind: "pending" } });
      const valid = () => current() && pending.current === attempt && claim.valid();
      void openMobileRemoteLink({ deviceId, key }, raw, call, valid).then(async (result) => {
        if (!current() || pending.current !== attempt) return;
        pending.current = null;
        if (result.kind === "stale" || !claim.valid()) {
          const code = live.current?.guard.claim().reason ?? "invalid";
          setPanel({ scope, raw, content: { kind: "failed", message: sourceFailureMessage({ code }) } });
          return;
        }
        if (result.kind === "opened") {
          const mod = await import("../components/MobilePortalModal");
          if (!current() || !claim.valid()) return;
          setPanel({
            scope,
            raw,
            content: {
              kind: "browser",
              item: result.item,
              items: [result.item],
              valid: claim.valid,
              modal: mod.MobilePortalModal as unknown as PortalModalComponent,
            },
          });
          return;
        }
        setPanel({ scope, raw, content: result });
      });
      return false;
    },
    [ask, call, current, deviceId, key, scope],
  );
  const openRemote = useCallback((raw: string) => request(raw), [request]);
  const shown = active && panel?.scope === scope ? panel : null;
  const needsDialog = Boolean(shown && shown.content.kind !== "browser");
  useEffect(() => {
    if (!needsDialog || dialogComp) return;
    let alive = true;
    void ensurePocketDialog().then((comp) => {
      if (alive) setDialogComp(() => comp);
    });
    return () => { alive = false; };
  }, [needsDialog, dialogComp]);
  if (!shown) return { openRemote, remotePanel: null, mediaScope };
  const { raw, content } = shown;
  if (content.kind === "browser") {
    if (!content.valid()) return { openRemote, remotePanel: null, mediaScope };
    const onChanged = () => {
      if (!current() || !content.valid()) return;
      void call(deviceId, "portal.list", { agent: key })
        .then((res) => {
          if (!current() || !content.valid()) return;
          const items = res.items.filter(
            (it) => it.hostId === deviceId && it.agentKey === key && !!it.id && !it.streamError,
          );
          setPanel((prev) => (prev !== shown ? prev : items.length ? { ...shown, content: { ...content, items } } : null));
        })
        .catch((error) => {
          if (current() && content.valid()) {
            setPanel((prev) =>
              prev !== shown ? prev : { ...shown, content: { kind: "failed", message: sourceFailureMessage(error) } },
            );
          }
        });
    };
    const remotePanel = React.createElement(content.modal, {
      visible: true,
      agent,
      items: content.items,
      initialItem: content.item,
      onDismiss: dismiss,
      onChanged,
      initialNotice: "网页暂不支持声音回传",
    });
    return { openRemote, remotePanel, mediaScope };
  }
  const copy = async () => {
    if (!current() || content.kind !== "failed") return;
    let ok = false;
    try {
      const clipboard = await import("expo-clipboard");
      ok = (await clipboard.setStringAsync(raw)) !== false;
    } catch {
      /* No native error text. */
    }
    if (current()) {
      setPanel((prev) =>
        prev === shown
          ? { ...shown, content: { ...content, copyNote: ok ? "已复制链接。" : "未能复制，请检查剪贴板权限。" } }
          : prev,
      );
    }
  };
  const actions = [{ label: "取消", onPress: dismiss }];
  if (content.kind === "failed") actions.push({ label: "复制链接", onPress: () => { void copy(); } });
  if (content.kind !== "pending") {
    actions.push({ label: content.kind === "ask" ? "在来源电脑打开" : "重试", onPress: () => { request(raw, true); } });
  }
  if (!dialogComp) return { openRemote, remotePanel: null, mediaScope };
  const remotePanel = React.createElement(dialogComp, {
    visible: true,
    onDismiss: dismiss,
    actions,
    title:
      content.kind === "ask"
        ? "在来源电脑打开网页？"
        : content.kind === "failed"
          ? "未能打开远程网页"
          : "正在连接来源电脑",
    body:
      content.kind === "failed"
        ? content.message + (content.copyNote ?? "")
        : content.kind === "ask"
          ? "网页会在来源电脑中打开，手机只显示远程画面。"
          : undefined,
  });
  return { openRemote, remotePanel, mediaScope };
}
