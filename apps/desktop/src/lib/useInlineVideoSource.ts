import { useEffect, useMemo, useRef, useState } from "react";
import { normalizeFileUriPath } from "./chatImages";
import { native } from "./native";
import { buildPortalP2pUrl, fetchPortalFileP2p } from "./portalClient";
import { getActiveToken, rpcCall } from "./relay";
import { liveStore, settingsStore } from "./store";

// Preserve the existing cap for non-streaming transfers and the portal ticket RPC deadline.
const MAX_WEBRTC_INLINE_VIDEO_BYTES = 32 * 1024 * 1024;
const TICKET_TIMEOUT_MS = 20_000;

interface VideoTarget {
  target: string;
  deviceId?: string;
  agentKey?: string;
  cwd?: string;
  previewUrl?: string;
}

let nextScope = 0;

/** Remount the media owner, not just its decoder, on path, host or viewer changes.
 * Never put viewer credentials or a signed preview URL into a React key or poster cache. */
export function useInlineVideoScope(props: VideoTarget, isLocal: boolean) {
  const viewer = settingsStore.use(s => s.deviceId);
  const server = settingsStore.use(s => s.server);
  const credential = liveStore.use(() => getActiveToken());
  const denied = liveStore.use(s => s.link === "unauthorized");
  const revision = useMemo(() => ++nextScope, [credential, denied, server, viewer, props.previewUrl]);
  return JSON.stringify([revision, isLocal, props.deviceId, props.agentKey, props.cwd, props.target]);
}

type VideoSource =
  | { kind: "direct"; url: string; size: number; expiresAt: number }
  | { kind: "blob"; url: string; size: number }
  | { kind: "loopback"; url: string }
  | { kind: "fallback" | "gone" | "missing" };

interface VideoRequest extends VideoTarget {
  rawLocalUrl: string | null;
  localPath: string | null;
  localCwd?: string;
  requested: boolean;
  knownMissing: boolean;
}

/** The card owns its source until its identity changes. Scrolling only releases the
 * decoder. In particular an already-started transfer can finish while off-screen. */
export function useInlineVideoSource({
  target, deviceId, agentKey, previewUrl, rawLocalUrl, localPath, localCwd, requested, knownMissing,
}: VideoRequest) {
  const [source, setSource] = useState<VideoSource | null>(null);
  const [started, setStarted] = useState(false);
  const retrying = useRef(false);
  const ownedBlob = useRef<string | null>(null);
  const gone = knownMissing || source?.kind === "gone" || source?.kind === "missing";
  // An expiring HTTP capability is checked on the next entry. Never interrupt
  // active playback or discard a completed transfer because its ticket aged out.
  const expired = useMemo(() => requested && source?.kind === "direct" &&
    source.expiresAt <= Date.now(), [requested, source]);

  useEffect(() => {
    if (requested) setStarted(true);
    else retrying.current = false;
    if (expired) setSource(null);
  }, [requested, expired]);

  // Own the URL from allocation onward, even if disposal wins the race with
  // React committing the state update. Never revoke caller-provided preview URLs.
  useEffect(() => () => {
    if (ownedBlob.current) URL.revokeObjectURL(ownedBlob.current);
    ownedBlob.current = null;
  }, [gone]);

  useEffect(() => {
    if (!started || gone || source) return;
    const controller = new AbortController();
    const { signal } = controller;
    const resolve = async () => {
      if (localPath) {
        const url = await native.registerLocalMediaUrl(localPath, localCwd);
        if (!signal.aborted) setSource(url ? { kind: "loopback", url } : { kind: previewUrl ? "fallback" : "missing" });
        return;
      }
      if (rawLocalUrl || !deviceId || !agentKey) return;
      const ticket = await rpcCall(deviceId, "portal.fileTicket", {
        agent: agentKey, path: normalizeFileUriPath(target),
      }, TICKET_TIMEOUT_MS);
      if (signal.aborted) return;
      const { size, expiresAt } = ticket;
      const url = buildPortalP2pUrl(deviceId, ticket);
      if (url) {
        setSource(expiresAt <= Date.now() ? { kind: "gone" } : { kind: "direct", url, size, expiresAt });
        return;
      }
      if (size <= MAX_WEBRTC_INLINE_VIDEO_BYTES) {
        const file = await fetchPortalFileP2p(deviceId, ticket, { signal });
        if (signal.aborted) return;
        if (file?.blob) {
          ownedBlob.current = URL.createObjectURL(file.blob);
          setSource({ kind: "blob", url: ownedBlob.current, size });
          return;
        }
      }
      setSource({ kind: "gone" });
    };
    void resolve().catch(() => {
      if (!signal.aborted) setSource({ kind: "gone" });
    });
    return () => controller.abort();
  }, [started, gone, source, localPath, localCwd, previewUrl, rawLocalUrl, deviceId, agentKey, target]);

  const onError = () => {
    // Renew a rejected URL once. Repeated failures must not create a request loop
    // or poison the shared missing-path cache for a different host or account.
    if (!retrying.current && (source?.kind === "direct" || source?.kind === "loopback")) {
      retrying.current = true;
      setSource(null);
    } else {
      setSource({ kind: rawLocalUrl && !localPath && !previewUrl ? "missing" : "gone" });
    }
  };
  const loopbackSettled = !localPath || Boolean(source);
  const resolved = source && "url" in source ? source.url : rawLocalUrl;
  return {
    src: gone || expired || !loopbackSettled ? null : resolved,
    ticketSize: source && "size" in source && source.size > 0 ? source.size : undefined,
    loopbackSettled,
    localMissing: source?.kind === "missing",
    status: gone ? "gone" : "available",
    onError,
  };
}
