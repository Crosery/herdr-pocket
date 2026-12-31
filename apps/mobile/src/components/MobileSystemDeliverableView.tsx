import { lazy, memo, Suspense, type ReactNode } from "react";
import { parseChatDeliverableEvent } from "@herdr-pocket/protocol";
import { resolveMobileDeliverableBaseUrl } from "../lib/mobileDeliverableWidget";

const LazyMobileDeliverableCard = lazy(() =>
  import("./MobileDeliverableCard").then((m) => ({ default: m.MobileDeliverableCard })),
);

/**
 * Lazy-loaded boundary for chat deliverable cards so normal chat renders never
 * eagerly pull native `expo` view imports during cold start or hermetic tests.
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
  if (!item) return <>{fallback}</>;
  return (
    <Suspense fallback={null}>
      <LazyMobileDeliverableCard
        item={item}
        directHttpBaseUrl={resolveMobileDeliverableBaseUrl(directEndpoint)}
        onOpenPath={onOpenPath}
      />
    </Suspense>
  );
});
