import { useCallback, useEffect, useMemo, useState } from "react";
import { Check, Copy, Download, FolderOpen, RefreshCw, Sparkles, Terminal, Trash2 } from "lucide-react";
import { copyToClipboard, detectPlatform, isTauri } from "../lib/bridge";
import { useClientConfig } from "../lib/config";
import { hrpNoServiceInstallCommand, resolvePrimaryCliDisplay } from "../lib/hrpOptional";
import { revealInFolderShortLabel, revealLocalFile } from "../lib/localFileActions";
import { native, type HrpCliStatus, type HrpIndexedPluginItem } from "../lib/native";
import { PocketBadge, PocketButton, useToast } from "./PocketUI";

/**
 * Optional CLI & Dynamic Index Skill management section for Desktop Settings.
 *
 * - Row 1: `atma` CLI primary binary detection (`~/.local/bin/atma`), reveal in file manager, refresh, and copyable `--no-service` install.
 * - Row 2: `atma` Dynamic Index Skill (`SKILL.md` + `reference/*.md`) live status, indexed domains/plugins,
 *   and one-click install / sync / uninstall (with copyable CLI fallbacks outside Tauri or before CLI install).
 */
export function HrpCliSection() {
  const toast = useToast();
  const cfg = useClientConfig();
  const inTauri = isTauri();
  const platform = detectPlatform();
  const installCmd = useMemo(() => hrpNoServiceInstallCommand(platform), [platform]);

  const [status, setStatus] = useState<HrpCliStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [busyAction, setBusyAction] = useState<"install" | "sync" | "uninstall" | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!inTauri) return;
    setLoading(true);
    try {
      const next = await native.hrpCliStatus();
      setStatus(next);
    } catch {
      // Keep previous status if probe transiently fails.
    } finally {
      setLoading(false);
    }
  }, [inTauri]);

  useEffect(() => {
    void refresh();
  }, [refresh, cfg.plugins.aiBrowser]);

  const handleCopy = useCallback(
    async (id: string, text: string, okMsg = "命令已复制") => {
      const ok = await copyToClipboard(text);
      if (ok) {
        setCopiedId(id);
        toast(okMsg);
        window.setTimeout(() => {
          setCopiedId((cur) => (cur === id ? null : cur));
        }, 1500);
      } else {
        toast("复制失败，请手动选中复制", true);
      }
    },
    [toast],
  );

  const { cliPath, usingLegacyOnlyCli } = resolvePrimaryCliDisplay(status);
  const handleReveal = useCallback(async () => {
    if (!cliPath) return;
    try {
      await revealLocalFile({ path: cliPath });
    } catch (e) {
      toast((e as Error).message || "打开所在目录失败", true);
    }
  }, [cliPath, toast]);

  const runSkillAction = useCallback(
    async (action: "install" | "sync" | "uninstall") => {
      if (!inTauri) return;
      setBusyAction(action);
      try {
        const next = await native.hrpSkillAction(action);
        if (next) {
          setStatus(next);
        } else {
          await refresh();
        }
        if (action === "install") toast("已安装 atma 动态索引 Skill");
        else if (action === "sync") toast("已同步 atma 动态索引 Skill");
        else toast("已卸载 atma 动态索引 Skill");
      } catch (e) {
        toast((e as Error).message || "Skill 操作失败", true);
      } finally {
        setBusyAction(null);
      }
    },
    [inTauri, refresh, toast],
  );

  const cliInstalled = Boolean(status?.installed);
  const skillInstalledCount = status?.skillInstalledCount ?? 0;
  const installedTargets = useMemo(
    () => (status?.skillTargets ?? []).filter((t) => t.installed),
    [status?.skillTargets],
  );
  const hasOutdatedTargets = installedTargets.some((t) => !t.upToDate);

  const indexedPlugins: HrpIndexedPluginItem[] = useMemo(() => {
    if (status?.indexedPlugins && status.indexedPlugins.length > 0) {
      return status.indexedPlugins;
    }
    return [
      {
        id: "ai-browser",
        cliName: "browser",
        prefix: "atma plugin browser",
        enabled: cfg.plugins.aiBrowser,
      },
    ];
  }, [cfg.plugins.aiBrowser, status?.indexedPlugins]);

  const canRunNativeSkill = inTauri && cliInstalled;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      {/* Row 1: hrp CLI binary */}
      <div className="sf-net-card" data-testid="atma-cli-card">
        <div className="sf-net-card-top">
          <div className="sf-net-card-main">
            <div className="sf-net-card-title">
              <Terminal size={15} />
              <span className="mono">atma</span>
              <span>命令行</span>
              {loading && !status ? (
                <PocketBadge tone="neutral">检测中</PocketBadge>
              ) : cliInstalled ? (
                <>
                  <PocketBadge tone="mint">已安装</PocketBadge>
                  {status?.version ? <PocketBadge tone="sky">v{status.version}</PocketBadge> : null}
                  {usingLegacyOnlyCli ? <PocketBadge tone="warn">旧版 hrp 兼容路径</PocketBadge> : null}
                  {status && !status.onPath ? <PocketBadge tone="warn">未加入 PATH</PocketBadge> : null}
                </>
              ) : (
                <PocketBadge tone="neutral">{inTauri ? "未安装" : "按需安装"}</PocketBadge>
              )}
            </div>
            <div className="sf-net-card-meta">
              {cliInstalled && cliPath ? (
                <span className="mono" style={{ overflowWrap: "anywhere" }}>
                  {cliPath}
                </span>
              ) : (
                "可选终端工具（兼容 hrp / herdr-pocket 旧别名），仅安装命令行、不强制注册后台服务"
              )}
            </div>
          </div>
          {inTauri ? (
            <span className="sf-combo">
              <PocketButton
                size="sm"
                variant="ghost"
                disabled={loading}
                onClick={() => void refresh()}
              >
                <RefreshCw size={13} className={loading ? "pk-spin" : undefined} />
                <span>刷新</span>
              </PocketButton>
            </span>
          ) : null}
        </div>

        {cliInstalled && cliPath && inTauri ? (
          <div className="sf-net-card-actions">
            <PocketButton size="sm" variant="soft" onClick={() => void handleReveal()}>
              <FolderOpen size={13} />
              <span>{revealInFolderShortLabel(platform)}</span>
            </PocketButton>
            <PocketButton
              size="sm"
              variant="ghost"
              onClick={() => void handleCopy("cli-path", cliPath, "路径已复制")}
            >
              {copiedId === "cli-path" ? <Check size={13} /> : <Copy size={13} />}
              <span>{copiedId === "cli-path" ? "已复制" : "复制路径"}</span>
            </PocketButton>
          </div>
        ) : (
          <div style={{ marginTop: 10 }}>
            <div className="local-deps-cmd">
              <code className="mono">{installCmd}</code>
              <PocketButton
                size="sm"
                variant="soft"
                onClick={() => void handleCopy("cli-install", installCmd, "安装命令已复制")}
                aria-label="复制 atma CLI 安装命令"
              >
                {copiedId === "cli-install" ? <Check size={13} /> : <Copy size={13} />}
                <span>{copiedId === "cli-install" ? "已复制" : "复制"}</span>
              </PocketButton>
            </div>
          </div>
        )}
      </div>

      {/* Row 2: hrp Dynamic Index Skill */}
      <div className="sf-net-card">
        <div className="sf-net-card-top">
          <div className="sf-net-card-main">
            <div className="sf-net-card-title">
              <Sparkles size={15} />
              <span className="mono">atma</span>
              <span>动态索引 Skill</span>
              {skillInstalledCount > 0 ? (
                <>
                  <PocketBadge tone={hasOutdatedTargets ? "warn" : "mint"}>
                    已安装 {skillInstalledCount} 处
                  </PocketBadge>
                  {hasOutdatedTargets ? <PocketBadge tone="warn">可同步</PocketBadge> : null}
                </>
              ) : (
                <PocketBadge tone="neutral">未安装</PocketBadge>
              )}
            </div>
            <div className="sf-net-card-meta">
              极简索引入口，插件变化时动态更新，非显式调用不触发
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", marginTop: 6 }}>
              <PocketBadge tone="sky">平台管理</PocketBadge>
              {indexedPlugins.map((p) => (
                <PocketBadge key={p.id} tone={p.enabled ? "mint" : "neutral"}>
                  {p.id}
                  {p.enabled ? "" : " · 未启用"}
                </PocketBadge>
              ))}
            </div>
            {installedTargets.length > 0 ? (
              <div
                className="sf-net-card-meta mono"
                style={{ marginTop: 6, overflowWrap: "anywhere" }}
              >
                已接入：{installedTargets.map((t) => `${t.harness}${t.upToDate ? "" : " (待同步)"}`).join(" · ")}
              </div>
            ) : null}
          </div>
        </div>

        <div className="sf-net-card-actions">
          {canRunNativeSkill ? (
            skillInstalledCount === 0 ? (
              <PocketButton
                size="sm"
                variant="soft"
                disabled={busyAction !== null}
                onClick={() => void runSkillAction("install")}
              >
                <Download size={13} />
                <span>{busyAction === "install" ? "安装中…" : "安装 Skill"}</span>
              </PocketButton>
            ) : (
              <>
                <PocketButton
                  size="sm"
                  variant="soft"
                  disabled={busyAction !== null}
                  onClick={() => void runSkillAction("sync")}
                >
                  <RefreshCw size={13} className={busyAction === "sync" ? "pk-spin" : undefined} />
                  <span>{busyAction === "sync" ? "同步中…" : "同步索引"}</span>
                </PocketButton>
                <PocketButton
                  size="sm"
                  variant="ghost"
                  disabled={busyAction !== null}
                  onClick={() => void runSkillAction("uninstall")}
                >
                  <Trash2 size={13} />
                  <span>{busyAction === "uninstall" ? "卸载中…" : "卸载"}</span>
                </PocketButton>
              </>
            )
          ) : (
            <>
              <PocketButton
                size="sm"
                variant="soft"
                onClick={() => void handleCopy("skill-install", "atma skill install")}
              >
                {copiedId === "skill-install" ? <Check size={13} /> : <Copy size={13} />}
                <span>{copiedId === "skill-install" ? "已复制" : "复制安装命令"}</span>
              </PocketButton>
              <PocketButton
                size="sm"
                variant="ghost"
                onClick={() => void handleCopy("skill-sync", "atma skill sync")}
              >
                {copiedId === "skill-sync" ? <Check size={13} /> : <Copy size={13} />}
                <span>{copiedId === "skill-sync" ? "已复制" : "复制同步命令"}</span>
              </PocketButton>
              <PocketButton
                size="sm"
                variant="ghost"
                onClick={() => void handleCopy("skill-uninstall", "atma skill uninstall")}
              >
                {copiedId === "skill-uninstall" ? <Check size={13} /> : <Copy size={13} />}
                <span>{copiedId === "skill-uninstall" ? "已复制" : "复制卸载命令"}</span>
              </PocketButton>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
