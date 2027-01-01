import { Suspense, useEffect, useState, type ComponentType, type ReactNode } from "react";

/**
 * Defer an initially closed lazy surface. After first use, let the child
 * observe open → closed (focus restore, native cleanup) and retain its
 * user choices until the owning pane unmounts.
 */
export function FirstOpenBoundary({ open, children }: { open: boolean; children: ReactNode }) {
  const [visited, setVisited] = useState(open);
  useEffect(() => {
    if (open) setVisited(true);
  }, [open]);
  return open || visited ? <Suspense fallback={null}>{children}</Suspense> : null;
}

/** A first screen has nothing to keep on screen while it loads. Commit its
 * actual view as soon as import resolves, without waiting for Suspense's
 * fallback reveal window. Keep subsequent mounts synchronous, and propagate
 * failures to the ordinary application error boundary. */
export function onFirstMount<Props extends object>(
  load: () => Promise<ComponentType<Props>>,
  loading: () => ReactNode = () => null,
) {
  let cached: ComponentType<Props> | undefined;
  return function DeferredSurface(props: Props) {
    const [View, show] = useState(() => cached);
    const [failure, fail] = useState<Error>();
    useEffect(() => {
      if (View) return;
      let current = true;
      void load().then(component => {
        cached = component;
        if (current) show(() => component);
      }, cause => {
        if (current) fail(cause instanceof Error ? cause : new Error(String(cause)));
      });
      return () => { current = false; };
    }, [View]);
    if (failure) throw failure;
    return View ? <View {...props} /> : loading();
  };
}
