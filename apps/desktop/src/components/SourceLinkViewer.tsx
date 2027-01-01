import { lazy, type ReactNode } from "react";
import { LinkViewerContext } from "../lib/inAppLinkRouter";

const Viewer = lazy(async () => ({ default: (await import("./PortalViewerModal")).PortalViewerModal }));

export function SourceLinkViewer({ children }: { children: ReactNode }) {
  return LinkViewerContext
    ? <LinkViewerContext.Provider value={Viewer}>{children}</LinkViewerContext.Provider>
    : children;
}
