import { memo, useEffect, useState, type ComponentType, type ReactNode } from "react";
import { parseChatDeliverableEvent, type ChatDeliverableItem } from "@herdr-pocket/protocol";
import { resolveMobileDeliverableBaseUrl } from "../lib/mobileDeliverableWidget";

type DeliverableCardComponent = ComponentType<{
  item: ChatDeliverableItem;
  directHttpBaseUrl?: string | null;
  onOpenPath?: (path: string) => void;
}>;

let cachedCardComponent: DeliverableCardComponent | null = null;

/**
 * Dynamically-loaded boundary for chat deliverable cards so normal chat renders never
 * eagerly pull native `expo` view imports or React `Suspense` during cold start or tests.
 */
export const MobileSystemDeliverableView = memo(function MobileSystemDeliverableView({
  text,
  directEndpoint,
  onOpenPath,
  fallback,
}: {
  text: string;
  directEndpoint?: { readonly addr: string; readonly port: number } | null;
  onOpenPath?: (path: string) => void;
  fallback: ReactNode;
}) {
  const item = parseChatDeliverableEvent({ kind: "system", text });
  const [CardComp, setCardComp] = useState<DeliverableCardComponent | null>(() => cachedCardComponent);
  useEffect(() => {
    if (!item || CardComp) return;
    let alive = true;
    void import("./MobileDeliverableCard").then((m) => {
      cachedCardComponent = m.MobileDeliverableCard;
      if (alive) setCardComp(() => m.MobileDeliverableCard);
    });
    return () => { alive = false; };
  }, [item, CardComp]);

  if (!item) return <>{fallback}</>;
  if (!CardComp) return null;
  return (
    <CardComp
      item={item}
      directHttpBaseUrl={resolveMobileDeliverableBaseUrl(directEndpoint)}
      onOpenPath={onOpenPath}
    />
  );
});
