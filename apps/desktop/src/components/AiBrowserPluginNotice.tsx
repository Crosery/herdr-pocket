import { useEffect, useState } from "react";
import { aiBrowserPluginNeedsReinstall } from "../lib/aiBrowserPlugin";
import { clientConfigStore, configValue, setConfig } from "../lib/config";
import { pluginStore, uninstallPlugin } from "../lib/extensions";
import { logger } from "../lib/log";
import { native } from "../lib/native";
import { openSettingsFrame } from "../shell/shellStore";
import { PocketButton, PocketModal } from "./PocketUI";

/**
 * After an update, an AI browser plugin turned on without the engine this build needs is uninstalled once and
 * the user is told to reinstall it from 扩展市场 (reinstalling downloads the engine).
 */
export function AiBrowserPluginNotice() {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!native.cefSupported()) return;
    let alive = true;
    let checked = false;
    const check = async () => {
      if (checked || !clientConfigStore.get().loaded) return;
      checked = true;
      if (!configValue<boolean>("plugins.aiBrowser")) return;
      const st = await native.cefEngineStatus().catch(() => null);
      if (!alive || !aiBrowserPluginNeedsReinstall(configValue<boolean>("plugins.aiBrowser"), st)) return;
      try {
        if (pluginStore.get().installed.some((p) => p.pack.id === "ai-browser")) uninstallPlugin("ai-browser");
        await setConfig("plugins.aiBrowser", false);
      } catch (err) {
        logger.warn("plugins", `ai-browser reinstall migration failed: ${(err as Error)?.message ?? String(err)}`);
        return;
      }
      logger.info("plugins", "ai-browser plugin taken down for reinstall", {
        engineInstalled: Boolean(st?.installed),
        engineVersion: st?.engineVersion ?? null,
        required: st?.requiredEngineVersion ?? null,
      });
      if (alive) setOpen(true);
    };
    void check();
    const off = clientConfigStore.subscribe(() => void check());
    return () => {
      alive = false;
      off();
    };
  }, []);

  return (
    <PocketModal open={open} onOpenChange={setOpen} title="AI 浏览器插件需要重新安装" width={440}>
      <p style={{ margin: 0, lineHeight: 1.6 }}>
        AI 浏览器已更新为新内核，旧插件已停用。请到「扩展市场」重新安装 AI 浏览器，安装时会自动下载新内核。
      </p>
      <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 16 }}>
        <PocketButton variant="ghost" onClick={() => setOpen(false)}>
          稍后
        </PocketButton>
        <PocketButton
          onClick={() => {
            setOpen(false);
            openSettingsFrame("plugins");
          }}
        >
          去扩展市场
        </PocketButton>
      </div>
    </PocketModal>
  );
}
