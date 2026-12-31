/**
 * Ordered, deduplicated container for one or more structured chat deliverable cards.
 */

import { memo, useMemo } from "react";
import type {
  ChatDeliverableFileItem,
  ChatDeliverableItem,
  ChatDeliverablePhotoItem,
} from "@herdr-pocket/protocol";
import { getDirectEndpoint } from "../lib/relay";
import { ChatDeliverableCard } from "./ChatDeliverableCard";
import type { WidgetPromptDispatchMeta } from "./ChatMicroWidgetFrame";
import "../styles/chat-deliverables.css";

/** Formats a direct host endpoint `{ addr, port }` into a safe HTTP base URL (avoiding mixed content on HTTPS H5). */
export function formatDirectDeliverableBaseUrl(
  ep: { readonly addr: string; readonly port: number } | null | undefined,
  pageProtocol?: string,
): string | null {
  if (!ep || !ep.addr?.trim() || !Number.isFinite(ep.port) || ep.port <= 0) return null;
  const bare = ep.addr.trim().replace(/^\[+|\]+$/g, "");
  if (!bare) return null;
  const isLoopback = bare === "127.0.0.1" || bare === "::1" || bare.toLowerCase() === "localhost";
  const proto = pageProtocol ?? (typeof window !== "undefined" ? window.location?.protocol : "http:");
  if (proto === "https:" && !isLoopback) return null;
  const host = bare.includes(":") ? `[${bare}]` : bare;
  return `http://${host}:${Math.round(ep.port)}`;
}

export interface ChatDeliverableListProps {
  readonly items: readonly ChatDeliverableItem[];
  readonly deviceId?: string;
  readonly agentKey?: string;
  readonly cwd?: string;
  readonly directHttpBaseUrl?: string | null;
  readonly onOpenFile?: (targetPath: string, item?: ChatDeliverableFileItem | ChatDeliverablePhotoItem) => void;
  readonly onDownloadFile?: (item: ChatDeliverableFileItem | ChatDeliverablePhotoItem, url: string | null) => void;
  readonly onRevealPath?: (item: ChatDeliverableFileItem | ChatDeliverablePhotoItem) => void;
  readonly onSendPrompt?: (promptText: string, meta: WidgetPromptDispatchMeta) => void;
}

export const ChatDeliverableList = memo(function ChatDeliverableList({
  items,
  deviceId,
  agentKey,
  cwd,
  directHttpBaseUrl,
  onOpenFile,
  onDownloadFile,
  onRevealPath,
  onSendPrompt,
}: ChatDeliverableListProps) {
  const resolvedBaseUrl = useMemo(() => {
    if (directHttpBaseUrl !== undefined) return directHttpBaseUrl;
    if (!deviceId) return null;
    return formatDirectDeliverableBaseUrl(getDirectEndpoint(deviceId));
  }, [deviceId, directHttpBaseUrl]);

  const uniqueItems = useMemo(() => {
    const seen = new Set<string>();
    const out: ChatDeliverableItem[] = [];
    for (const item of items) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      out.push(item);
    }
    return out;
  }, [items]);

  if (uniqueItems.length === 0) return null;

  return (
    <div className="chat-deliv-list" data-testid="chat-deliverable-list">
      {uniqueItems.map((item) => (
        <ChatDeliverableCard
          key={item.id}
          item={item}
          directHttpBaseUrl={resolvedBaseUrl}
          deviceId={deviceId}
          agentKey={agentKey}
          cwd={cwd}
          onOpenFile={onOpenFile}
          onDownloadFile={onDownloadFile}
          onRevealPath={onRevealPath}
          onSendPrompt={onSendPrompt}
        />
      ))}
    </div>
  );
});
