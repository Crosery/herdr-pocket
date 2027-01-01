import { lazy, Suspense, type ComponentProps } from "react";
export type { FileViewerHeadState } from "./WorkbenchView";

// Editor, preview codecs and browser tools belong to the first file/tree/web
// request, not every chat. Never suspend the agent, its terminal, or the rest
// of a split layout while resolving a sibling surface.
const Tree = lazy(() => import("./WorkbenchView").then(m => ({ default: m.FileTree })));
const Viewer = lazy(() => import("./WorkbenchView").then(m => ({ default: m.FileViewer })));
const Browser = lazy(() => import("./WorkbenchView").then(m => ({ default: m.WebPane })));

export function FileTree(props: ComponentProps<typeof Tree>) {
  return <Suspense fallback={null}><Tree {...props} /></Suspense>;
}

export function FileViewer(props: ComponentProps<typeof Viewer>) {
  return <Suspense fallback={null}><Viewer {...props} /></Suspense>;
}

export function WebPane(props: ComponentProps<typeof Browser>) {
  return <Suspense fallback={null}><Browser {...props} /></Suspense>;
}
