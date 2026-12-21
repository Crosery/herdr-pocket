import { useEffect, useMemo, useState } from "react";
import { Film, Image as ImageIcon, Smile, Volume2 } from "lucide-react";
import type { AssistantItemAttachment } from "@herdr-pocket/protocol";
import {
  getCachedAssistantAttachmentUrl,
  loadAssistantAttachmentBlobUrl,
} from "../lib/assistantAttachments";
import { getActiveToken } from "../lib/relay";
import { PocketBadge } from "./PocketUI";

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

  const [resolvedUrls, setResolvedUrls] = useState<Record<string, string>>(() => {
    const initial: Record<string, string> = {};
    for (const att of mediaItems) {
      const hit = getCachedAssistantAttachmentUrl(att, server);
      if (hit) initial[att.id] = hit;
    }
    return initial;
  });

  useEffect(() => {
    let alive = true;
    const pending = mediaItems.filter((att) => !att.previewUrl && Boolean(att.url) && !resolvedUrls[att.id]);
    if (pending.length === 0) return;
    const token = server ? getActiveToken(server) : null;
    for (const att of pending) {
      void loadAssistantAttachmentBlobUrl(att, server, token).then((blobUrl) => {
        if (!alive || !blobUrl) return;
        setResolvedUrls((prev) => (prev[att.id] === blobUrl ? prev : { ...prev, [att.id]: blobUrl }));
      });
    }
    return () => {
      alive = false;
    };
  }, [mediaItems, resolvedUrls, server]);

  if (mediaItems.length === 0) return null;

  return (
    <div className="asst-media-rail" data-testid="assistant-media-attachments">
      {mediaItems.map((att) => {
        const src = att.previewUrl || resolvedUrls[att.id] || undefined;

        if (att.kind === "sticker") {
          return (
            <figure
              key={att.id}
              className="asst-sticker-tile"
              data-testid={`media-sticker-${att.id}`}
            >
              {src ? (
                <img
                  className="asst-sticker-img"
                  src={src}
                  alt={att.caption || att.name}
                  loading="lazy"
                  decoding="async"
                />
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
              key={att.id}
              className="asst-media-video-card"
              data-testid={`media-video-${att.id}`}
            >
              {src ? (
                <video
                  className="asst-media-video"
                  src={src}
                  controls
                  playsInline
                  preload="metadata"
                />
              ) : (
                <div className="asst-media-placeholder">
                  <Film size={18} style={{ marginRight: 6 }} />
                  正在加载视频…
                </div>
              )}
              <div className="asst-media-meta-row">
                <span className="truncate">{att.caption || att.name}</span>
                {att.durationSec ? <span className="mono">{att.durationSec}s</span> : null}
              </div>
            </div>
          );
        }

        if (att.kind === "audio") {
          return (
            <div
              key={att.id}
              className="asst-media-audio-card"
              data-testid={`media-audio-${att.id}`}
            >
              <div className="asst-media-meta-row">
                <span style={{ display: "inline-flex", alignItems: "center", gap: 5, minWidth: 0 }}>
                  <Volume2 size={14} />
                  <span className="truncate">{att.name}</span>
                </span>
                {att.durationSec ? <span className="mono">{att.durationSec}s</span> : null}
              </div>
              {src ? (
                <audio className="asst-media-audio" src={src} controls preload="metadata" />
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
            key={att.id}
            className="asst-media-svg-card"
            data-testid={`media-${att.kind}-${att.id}`}
          >
            {src ? (
              <img
                className="asst-media-svg-img"
                src={src}
                alt={att.caption || att.name}
                loading="lazy"
                decoding="async"
              />
            ) : (
              <div className="asst-media-placeholder">
                <ImageIcon size={18} style={{ marginRight: 6 }} />
                加载图像中…
              </div>
            )}
            <figcaption className="asst-media-meta-row">
              <span className="truncate">{att.caption || att.name}</span>
              {att.width && att.height ? (
                <span className="mono">
                  {att.width}×{att.height}
                </span>
              ) : null}
            </figcaption>
          </figure>
        );
      })}
    </div>
  );
}
