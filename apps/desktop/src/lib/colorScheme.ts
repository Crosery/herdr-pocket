import { useEffect, useState } from "react";

export type ActiveColorScheme = "light" | "dark";

export function readActiveColorScheme(): ActiveColorScheme {
  if (typeof document !== "undefined") {
    const attr = document.documentElement.getAttribute("data-theme");
    if (attr === "dark" || attr === "light") return attr;
  }
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }
  return "light";
}

/** Tracks active desktop light/dark theme (including `[data-theme]` overrides). */
export function useActiveColorScheme(): ActiveColorScheme {
  const [scheme, setScheme] = useState<ActiveColorScheme>(readActiveColorScheme);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const sync = () => setScheme(readActiveColorScheme());
    sync();
    const obs =
      typeof MutationObserver !== "undefined" ? new MutationObserver(sync) : null;
    obs?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    const mq =
      typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-color-scheme: dark)")
        : null;
    mq?.addEventListener?.("change", sync);
    return () => {
      obs?.disconnect();
      mq?.removeEventListener?.("change", sync);
    };
  }, []);

  return scheme;
}
