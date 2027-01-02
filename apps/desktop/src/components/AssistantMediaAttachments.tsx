import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertCircle, Film, Image as ImageIcon, RefreshCw, Smile, Volume2 } from "lucide-react";
import type { AssistantItemAttachment } from "@herdr-pocket/protocol";
import {
  assistantAttachmentCacheStore,
  evictAssistantAttachmentBlobUrl,
  getAssistantAttachmentCacheEpoch,
  getCachedAssistantAttachmentUrl,
  loadAssistantAttachmentBlobUrl,
} from "../lib/assistantAttachments";
import { getActiveToken } from "../lib/relay";
import { PocketBadge, PocketButton } from "./PocketUI";
import { MediaExternalActionButtons } from "./MediaExternalActions";

const RICH_MEDIA_KINDS = new Set<AssistantItemAttachment["kind"]>(["sticker", "video", "audio", "svg"]);

function isRichMediaAttachment(att: AssistantItemAttachment): boolean {
  return RICH_MEDIA_KINDS.has(att.kind);
}

export interface AssistantMediaAttachmentsProps {
  attachments?: readonly AssistantItemAttachment[];
  server: string | null | undefined;
  /** When true, also renders `kind === "image"` items here (used in standalone preview harnesses). */
  includeImages?: boolean;
}

export function AssistantMediaAttachments({
  attachments,
  server,
  includeImages = false,
}: AssistantMediaAttachmentsProps) {
  const mediaItems = useMemo(
    () =>
      (attachments ?? []).filter((att) =>
        includeImages ? isRichMediaAttachment(att) || att.kind === "image" : isRichMediaAttachment(att),
      ),
    [attachments, includeImages],
  );

  const cacheEpoch = assistantAttachmentCacheStore.use((s) => s.epoch);
  const [resolvedUrls, setResolvedUrls] = useState<Record<string, string>>(() => {
    const initial: Record<string, string> = {};
    const token = server ? getActiveToken(server) : null;
    for (const att of mediaItems) {
      const hit = getCachedAssistantAttachmentUrl(att, server, token);
      if (hit) initial[att.id] = hit;
    }
    return initial;
  });
  const [failedIds, setFailedIds] = useState<Record<string, true>>({});
  const [retryNonce, setRetryNonce] = useState(0);
  const resolvedRef = useRef(resolvedUrls);
  resolvedRef.current = resolvedUrls;
  const failedRef = useRef(failedIds);
  failedRef.current = failedIds;
  const inFlightIdsRef = useRef<Set<string>>(new Set());

  // Reset cached URLs & error state cleanly whenever active Relay server or viewer auth generation switches.
  useEffect(() => {
    const next: Record<string, string> = {};
    const token = server ? getActiveToken(server) : null;
    for (const att of mediaItems) {
      const hit = getCachedAssistantAttachmentUrl(att, server, token);
      if (hit) next[att.id] = hit;
    }
    resolvedRef.current = next;
    failedRef.current = {};
    setResolvedUrls(next);
    setFailedIds({});
    inFlightIdsRef.current.clear();
  }, [server, cacheEpoch]);

  useEffect(() => {
    let alive = true;
    const capturedEpoch = cacheEpoch;
    const pending = mediaItems.filter(
      (att) =>
        !att.previewUrl &&
        Boolean(att.url) &&
        !resolvedRef.current[att.id] &&
        !failedRef.current[att.id] &&
        !inFlightIdsRef.current.has(att.id),
    );
    if (pending.length === 0) return;
    const token = server ? getActiveToken(server) : null;
    for (const att of pending) {
      inFlightIdsRef.current.add(att.id);
      void loadAssistantAttachmentBlobUrl(att, server, token)
        .then((resolvedUrl) => {
          inFlightIdsRef.current.delete(att.id);
          if (!alive || capturedEpoch !== getAssistantAttachmentCacheEpoch()) return;
          if (resolvedUrl) {
            setResolvedUrls((prev) => (prev[att.id] === resolvedUrl ? prev : { ...prev, [att.id]: resolvedUrl }));
            setFailedIds((prev) => {
              if (!prev[att.id]) return prev;
              const next = { ...prev };
              delete next[att.id];
              return next;
            });
          } else {
            setFailedIds((prev) => (prev[att.id] ? prev : { ...prev, [att.id]: true }));
          }
        })
        .catch(() => {
          inFlightIdsRef.current.delete(att.id);
          if (!alive || capturedEpoch !== getAssistantAttachmentCacheEpoch()) return;
          setFailedIds((prev) => (prev[att.id] ? prev : { ...prev, [att.id]: true }));
        });
    }
    return () => {
      alive = false;
      for (const att of pending) inFlightIdsRef.current.delete(att.id);
    };
  }, [mediaItems, retryNonce, server, cacheEpoch]);

  const handleRetry = useCallback(
    (att: AssistantItemAttachment) => {
      evictAssistantAttachmentBlobUrl(att, server, { expectedEpoch: cacheEpoch });
      inFlightIdsRef.current.delete(att.id);
      setResolvedUrls((prev) => {
        if (!prev[att.id]) return prev;
        const next = { ...prev };
        delete next[att.id];
        return next;
      });
      setFailedIds((prev) => {
        if (!prev[att.id]) return prev;
        const next = { ...prev };
        delete next[att.id];
        return next;
      });
      setRetryNonce((n) => n + 1);
    },
    [server, cacheEpoch],
  );

  const markMediaError = useCallback(
    (att: AssistantItemAttachment, failedSrc: string) => {
      if (cacheEpoch !== getAssistantAttachmentCacheEpoch()) return;
      if (resolvedRef.current[att.id] && resolvedRef.current[att.id] !== failedSrc) return;
      evictAssistantAttachmentBlobUrl(att, server, { expectedUrl: failedSrc, expectedEpoch: cacheEpoch });
      setResolvedUrls((prev) => {
        if (prev[att.id] !== failedSrc) return prev;
        const next = { ...prev };
        delete next[att.id];
        return next;
      });
      setFailedIds((prev) => (prev[att.id] ? prev : { ...prev, [att.id]: true }));
    },
    [server, cacheEpoch],
  );

  if (mediaItems.length === 0) return null;

  const renderErrorFallback = (att: AssistantItemAttachment) => (
    <div
      className="asst-media-placeholder asst-media-error"
      data-testid={`media-error-${att.id}`}
      style={{ flexDirection: "column", gap: 6, padding: 10 }}
    >
      <span style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: "calc(11.5px * var(--ts, 1))" }}>
        <AlertCircle size={15} />
        媒体加载失败
      </span>
      <PocketButton
        size="sm"
        variant="ghost"
        data-testid={`media-retry-${att.id}`}
        onClick={() => handleRetry(att)}
      >
        <RefreshCw size={12} />
        <span>点击重试</span>
      </PocketButton>
    </div>
  );

  return (
    <div className="asst-media-rail" data-testid="assistant-media-attachments">
      {mediaItems.map((att) => {
        const src = att.previewUrl || resolvedUrls[att.id] || undefined;
        const isFailed = Boolean(failedIds[att.id]);

        if (att.kind === "sticker") {
          return (
            <figure
              key={`${cacheEpoch}:${att.id}`}
              className="asst-sticker-tile"
              data-testid={`media-sticker-${att.id}`}
            >
              {src && !isFailed ? (
                <img
                  className="asst-sticker-img"
                  src={src}
                  alt={att.caption || att.name}
                  loading="lazy"
                  decoding="async"
                  onError={() => markMediaError(att, src)}
                />
              ) : isFailed ? (
                renderErrorFallback(att)
              ) : (
                <div className="asst-media-placeholder">
                  <Smile size={20} style={{ marginRight: 6 }} />
                  加载表情中…
                </div>
              )}
              {att.caption || att.name ? (
                <figcaption className="asst-sticker-caption">{att.caption || att.name}</figcaption>
              ) : null}
              {att.tags?.length ? (
                <div className="asst-sticker-tags">
                  {att.tags.slice(0, 3).map((tag) => (
                    <PocketBadge key={tag} tone="neutral">
                      {tag}
                    </PocketBadge>
                  ))}
                </div>
              ) : null}
            </figure>
          );
        }

        if (att.kind === "video") {
          return (
            <div
              key={`${cacheEpoch}:${att.id}`}
              className="asst-media-video-card"
              data-testid={`media-video-${att.id}`}
            >
              {src && !isFailed ? (
                <video
                  className="asst-media-video"
                  src={src}
                  controls
                  playsInline
                  preload="metadata"
                  onError={() => markMediaError(att, src)}
                />
              ) : isFailed ? (
                renderErrorFallback(att)
              ) : (
                <div className="asst-media-placeholder">
                  <Film size={18} style={{ marginRight: 6 }} />
                  正在加载视频…
                </div>
              )}
              <div className="asst-media-meta-row">
                <span className="truncate">{att.caption || att.name}</span>
                <span style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
                  {att.durationSec ? <span className="mono">{att.durationSec}s</span> : null}
                  {src && !isFailed ? (
                    <MediaExternalActionButtons variant="icon" target={{ mediaUrl: src, fileName: att.name }} />
                  ) : null}
                </span>
              </div>
            </div>
          );
        }

        if (att.kind === "audio") {
          return (
            <div
              key={`${cacheEpoch}:${att.id}`}
              className="asst-media-audio-card"
              data-testid={`media-audio-${att.id}`}
            >
              <div className="asst-media-meta-row">
                <span style={{ display: "inline-flex", alignItems: "center", gap: 5, minWidth: 0 }}>
                  <Volume2 size={14} />
                  <span className="truncate">{att.name}</span>
                </span>
                <span style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
                  {att.durationSec ? <span className="mono">{att.durationSec}s</span> : null}
                  {src && !isFailed ? (
                    <MediaExternalActionButtons variant="icon" target={{ mediaUrl: src, fileName: att.name }} />
                  ) : null}
                </span>
              </div>
              {src && !isFailed ? (
                <audio
                  className="asst-media-audio"
                  src={src}
                  controls
                  preload="metadata"
                  onError={() => markMediaError(att, src)}
                />
              ) : isFailed ? (
                renderErrorFallback(att)
              ) : (
                <span style={{ fontSize: "calc(11px * var(--ts, 1))", color: "var(--faint)" }}>
                  正在加载音频…
                </span>
              )}
            </div>
          );
        }

        // `svg` or standalone `image`
        return (
          <figure
            key={`${cacheEpoch}:${att.id}`}
            className="asst-media-svg-card"
            data-testid={`media-${att.kind}-${att.id}`}
          >
            {src && !isFailed ? (
              <img
                className="asst-media-svg-img"
                src={src}
                alt={att.caption || att.name}
                loading="lazy"
                decoding="async"
                onError={() => markMediaError(att, src)}
              />
            ) : isFailed ? (
              renderErrorFallback(att)
            ) : (
              <div className="asst-media-placeholder">
                <ImageIcon size={18} style={{ marginRight: 6 }} />
                加载图像中…
              </div>
            )}
            <figcaption className="asst-media-meta-row">
              <span className="truncate">{att.caption || att.name}</span>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
                {att.width && att.height ? (
                  <span className="mono">
                    {att.width}×{att.height}
                  </span>
                ) : null}
                {src && !isFailed ? (
                  <MediaExternalActionButtons variant="icon" target={{ mediaUrl: src, fileName: att.name }} />
                ) : null}
              </span>
            </figcaption>
          </figure>
        );
      })}
    </div>
  );
}
