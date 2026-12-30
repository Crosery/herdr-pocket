import { ExternalLink, RefreshCw } from "lucide-react";
import { PocketButton } from "./PocketUI";

export interface NativeBrowserOpenErrorCardProps {
  error: string;
  url: string;
  onRetry: () => void;
  onOpenExternal: () => void;
}

/**
 * Clickable recovery card shown in `WebPane` whenever native `browserOpen()` fails
 * (e.g. surface creation failure or saturated all-visible panel pool) so the pane
 * never degrades into a silent blank white screen.
 */
export function NativeBrowserOpenErrorCard({
  error,
  url,
  onRetry,
  onOpenExternal,
}: NativeBrowserOpenErrorCardProps) {
  return (
    <div
      className="web-native-error"
      role="alert"
      data-testid="native-browser-open-error"
      style={{
        position: "absolute",
        inset: 0,
        zIndex: 8,
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        gap: "12px",
        padding: "24px",
        background: "var(--page)",
        color: "var(--ink)",
        textAlign: "center",
      }}
    >
      <div
        style={{
          maxWidth: "460px",
          width: "100%",
          padding: "18px 20px",
          borderRadius: "12px",
          border: "1px solid var(--divider)",
          background: "var(--surface)",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          gap: "10px",
        }}
      >
        <strong style={{ fontSize: "calc(14px * var(--ts, 1))", color: "var(--ink)" }}>
          内置浏览器页面未能打开
        </strong>
        <p
          data-testid="native-browser-open-error-msg"
          style={{
            margin: 0,
            fontSize: "calc(12.5px * var(--ts, 1))",
            color: "var(--muted)",
            overflowWrap: "anywhere",
          }}
        >
          {error}
        </p>
        {url && url !== "about:blank" ? (
          <div
            className="mono truncate"
            title={url}
            style={{
              maxWidth: "100%",
              fontSize: "calc(11px * var(--ts, 1))",
              color: "var(--faint)",
            }}
          >
            {url}
          </div>
        ) : null}
        <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", justifyContent: "center", marginTop: "4px" }}>
          <PocketButton size="sm" variant="primary" data-testid="native-browser-retry-btn" onClick={onRetry}>
            <RefreshCw size={13} aria-hidden="true" />
            <span>重试打开</span>
          </PocketButton>
          <PocketButton size="sm" variant="soft" data-testid="native-browser-open-external-btn" onClick={onOpenExternal}>
            <ExternalLink size={13} aria-hidden="true" />
            <span>在系统浏览器打开</span>
          </PocketButton>
        </div>
      </div>
    </div>
  );
}
