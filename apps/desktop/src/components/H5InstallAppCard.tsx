import { useMemo, useState } from "react";
import { Download, Monitor, Share, Smartphone } from "lucide-react";
import { isH5Web } from "../lib/bridge";
import { resolveH5InstallCopy } from "../lib/entryScreenMeta";
import { recognizeWebDevice } from "../lib/h5Identity";
import { promptNativePwaInstall, pwaStore } from "../lib/pwa";
import { PocketBadge, PocketButton, PocketModal, useToast } from "./PocketUI";
import { SetRow } from "../views/settings/rows";
import "../styles/entry-polish.css";

const MOBILE_INSTALL_DEFAULT_TITLE = "把 Atmamis 加到手机桌面";

/** Shows a native WebAPK / Desktop PWA install CTA or platform-matched install guide. */
export function H5InstallAppCard({ compact = false }: { compact?: boolean }) {
  const toast = useToast();
  const { standalone, canPromptInstall } = pwaStore.use((s) => s);
  const [guideOpen, setGuideOpen] = useState(false);
  const copy = useMemo(() => {
    const dev = recognizeWebDevice();
    const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
    return resolveH5InstallCopy(dev, ua, canPromptInstall);
  }, [canPromptInstall]);

  if (!isH5Web()) return null;

  const triggerInstall = async () => {
    if (canPromptInstall) {
      const outcome = await promptNativePwaInstall();
      if (outcome === "accepted") {
        toast("已将 Atmamis 添加到桌面");
        return;
      }
      if (outcome === "dismissed") return;
    }
    setGuideOpen(true);
  };

  if (standalone) {
    if (compact) return null;
    return (
      <SetRow title={copy.standaloneTitle} about={copy.standaloneAbout}>
        <PocketBadge tone="mint">独立桌面应用已启用</PocketBadge>
      </SetRow>
    );
  }

  return (
    <>
      {compact ? (
        <div
          className="h5-install-strip"
          data-testid="h5-install-strip"
          data-form-factor={copy.isDesktop ? "desktop" : "mobile"}
        >
          <div className="grow min-w-0">
            <div className="h5-install-title">
              {copy.compactTitle || (!copy.isDesktop ? MOBILE_INSTALL_DEFAULT_TITLE : "")}
            </div>
            <div className="faint">{copy.compactDesc}</div>
          </div>
          <PocketButton size="sm" variant={canPromptInstall ? "primary" : "soft"} onClick={() => void triggerInstall()}>
            {canPromptInstall ? <Download size={14} /> : copy.isDesktop ? <Monitor size={14} /> : <Share size={14} />}
            <span>{copy.ctaLabel}</span>
          </PocketButton>
        </div>
      ) : (
        <SetRow title={copy.rowTitle} about={copy.rowAbout}>
          <PocketButton size="sm" variant={canPromptInstall ? "primary" : "soft"} onClick={() => void triggerInstall()}>
            {copy.isDesktop ? <Monitor size={14} /> : <Smartphone size={14} />}
            <span>{copy.ctaLabel}</span>
          </PocketButton>
        </SetRow>
      )}

      <PocketModal
        open={guideOpen}
        onOpenChange={setGuideOpen}
        title={copy.modalTitle}
        subtitle={copy.guideLabel}
        width={420}
      >
        <div className="stack" style={{ gap: 12 }}>
          <ol className="steps-list h5-install-steps">
            {copy.steps.map((step, i) => (
              <li key={i}>{step}</li>
            ))}
          </ol>
          <div className="row" style={{ justifyContent: "flex-end" }}>
            <PocketButton size="sm" variant="primary" onClick={() => setGuideOpen(false)}>
              知道了
            </PocketButton>
          </div>
        </div>
      </PocketModal>
    </>
  );
}
