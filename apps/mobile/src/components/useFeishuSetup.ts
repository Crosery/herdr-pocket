import { useEffect, useState } from "react";

// Load both controls together: the target picker and the binding card
// must always describe the same assistant, including on quick re-entry.
type Setup = {
  FeishuCardComp: typeof import("./MobileFeishuBotCard").MobileFeishuBotCard;
  FeishuTargetBarComp: typeof import("./MobileFeishuTargetBar").MobileFeishuTargetBar;
};

export function useFeishuSetup(enabled: boolean, notify: (message: string, isError: boolean) => void) {
  const [setup, setSetup] = useState<Setup | null>(null);
  useEffect(() => {
    if (!enabled || setup) return;
    let active = true;
    void Promise.all([import("./MobileFeishuBotCard"), import("./MobileFeishuTargetBar")])
      .then(([card, bar]) => {
        if (active) setSetup({ FeishuCardComp: card.MobileFeishuBotCard, FeishuTargetBarComp: bar.MobileFeishuTargetBar });
      })
      .catch(() => {
        if (active) notify("飞书连接组件未能加载，请重新打开。", true);
      });
    return () => { active = false; };
  }, [enabled, notify, setup]);
  return setup;
}
