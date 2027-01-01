import { useCallback, useEffect, useState } from "react";
import { Lock, Wand2 } from "lucide-react";
import { assistantAvatarStore, setLiveAvatarDiyEnabled } from "../../lib/assistantAvatarStore";
import { loadAssistantSettings, updateAssistantSettings, useTeaHouseEnabled } from "../../lib/assistant";
import { LiveAvatarDiyModal } from "../../components/LiveAvatarDiyModal";
import { PocketBadge, PocketButton, PocketSwitch, useToast } from "../../components/PocketUI";
import { PaneTitle, SetHeading } from "./rows";

export function ExperimentalPane({ mobileLayout = false }: { mobileLayout?: boolean } = {}) {
  const toast = useToast();

  const [studioOpen, setStudioOpen] = useState(false);
  const liveAvatarDiyEnabled = assistantAvatarStore.use((s) => s.liveAvatarDiyEnabled);
  const teaHouseOn = useTeaHouseEnabled();
  const [teaHouseBusy, setTeaHouseBusy] = useState(false);

  useEffect(() => {
    void loadAssistantSettings().catch(() => {});
  }, []);

  const handleToggleTeaHouse = useCallback(
    async (checked: boolean) => {
      setTeaHouseBusy(true);
      try {
        await updateAssistantSettings({ teaHouseEnabled: checked });
        const entry = mobileLayout ? "更多 → 伙伴" : "右侧侧栏与顶部伙伴栏目";
        toast(checked ? `已开启伙伴（实验性），可在${entry}使用` : "已关闭伙伴（实验性）");
      } catch (err) {
        toast((err as Error).message || "更新伙伴开关失败", true);
      } finally {
        setTeaHouseBusy(false);
      }
    },
    [mobileLayout, toast],
  );

  return (
    <div className="pane" data-testid="experimental-settings-pane">
      {studioOpen && liveAvatarDiyEnabled && <LiveAvatarDiyModal open onOpenChange={setStudioOpen} />}
      <PaneTitle title="实验性功能" />

      <SetHeading>实验特性</SetHeading>

      <div data-testid="exp-primary-cards">
        {/* 1. Experimental 2.5D Dynamic Avatar DIY Studio (default OFF) */}
        <div className="sf-net-card" data-testid="exp-card-live-avatar-diy">
          <div className="sf-net-card-top">
            <div className="sf-net-card-main">
              <div className="sf-net-card-title">
                <Wand2 size={15} />
                <span>动态形象工坊（实验性）</span>
                <PocketBadge tone={liveAvatarDiyEnabled ? "mint" : "neutral"}>
                  {liveAvatarDiyEnabled ? "已开启" : "已关闭"}
                </PocketBadge>
              </div>
              <div className="sf-net-card-meta">
                在助理头像中调整五官、配色和动作，预览后再应用。
              </div>
              {liveAvatarDiyEnabled && (
                <PocketButton variant="soft" size="sm" data-testid="exp-open-avatar-studio" onClick={() => setStudioOpen(true)}>
                  打开形象工坊
                </PocketButton>
              )}
            </div>
            <PocketSwitch
              checked={liveAvatarDiyEnabled}
              onCheckedChange={(v) => {
                setLiveAvatarDiyEnabled(v);
                toast(v ? "已开启「动态形象工坊（实验性）」" : "已关闭「动态形象工坊（实验性）」");
              }}
              label="动态形象工坊（实验性）"
              data-testid="exp-live-avatar-diy-switch"
            />
          </div>
        </div>

        {/* 2. Experimental Multi-Device Partner Space (default OFF) */}
        <div className="sf-net-card" style={{ marginTop: 10 }} data-testid="exp-card-tea-house">
          <div className="sf-net-card-top">
            <div className="sf-net-card-main">
              <div className="sf-net-card-title">
                <Lock size={15} />
                <span>伙伴（实验性）</span>
                <PocketBadge tone={teaHouseOn ? "mint" : "neutral"}>
                  {teaHouseOn ? "已开启" : "已关闭"}
                </PocketBadge>
              </div>
              <div className="sf-net-card-meta">
                好友与私人助理的多端即时互通与协作空间。
              </div>
            </div>
            <PocketSwitch
              checked={teaHouseOn}
              disabled={teaHouseBusy}
              onCheckedChange={(v) => void handleToggleTeaHouse(v)}
              label="伙伴（实验性）"
              data-testid="exp-tea-house-switch"
            />
          </div>
        </div>
      </div>
    </div>
  );
}
