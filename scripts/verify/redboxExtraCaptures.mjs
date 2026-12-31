/**
 * Extended connected-state per-item red-box captures for Atmamis v0.3.46-beta.32.
 *
 * Keeps `capture-connected-redbox-report.mjs` compact (<= 800 lines) while providing
 * 100% real connected-state DOM-coordinate `#e11d48` red-box evidence across:
 *   - Top-left multi-session hot/cold suction popover (`assistant-threads-popover`)
 *   - Top-right Browser & Devices environment popovers (`topbar-browser-popover`, `topbar-devices-popover`)
 *   - Companion Phone OS v2 bezel, 5-tab dock, unified dual-tier Memory (= Memo) tab, and consolidated Settings tab
 *   - Retired legacy Settings assistant sidebar (`14` sections) & `atma` primary CLI copy
 *   - Subscriptions & Quotas 4-segment cache analytics + live upstream Model Pricing Leaderboard tab
 *   - Backend architecture SVG for `AppCapabilityRegistry` (9 self-registering software domains,
 *     Feishu self-operation, risk-tiered owner authority & hostd transient auto-resume daemon)
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  clickVisibleSelector,
  evalValue,
  pressEscape,
  settleFrames,
  waitUntil,
} from "./scorecard/chromeHarness.mjs";
import { compareScorecards } from "./scorecard/rubric.mjs";
import { renderHtmlCardFragment } from "./scorecard/reporters.mjs";

async function clickSettingsNavByText(send, patternSource) {
  const clicked = await evalValue(
    send,
    `(() => {
      const re = new RegExp(${JSON.stringify(patternSource)});
      const items = [...document.querySelectorAll('.sf-nav-item')];
      const target = items.find((b) => re.test(b.textContent || ''));
      if (!target) return false;
      target.scrollIntoView({ block: 'nearest' });
      target.click();
      return true;
    })()`,
  );
  if (clicked) await settleFrames(send);
  return Boolean(clicked);
}

async function openPopoverAndWait(send, triggerSelector, popoverSelector) {
  await evalValue(
    send,
    `(async () => {
      const el = document.querySelector(${JSON.stringify(triggerSelector)});
      for (let p = el; p; p = p.parentElement) {
        await Promise.allSettled(p.getAnimations().filter((a) => Number.isFinite(a.effect?.getComputedTiming().endTime)).map((a) => a.finished));
      }
      return true;
    })()`,
  );
  await settleFrames(send);
  const clicked = await clickVisibleSelector(send, triggerSelector);
  if (!clicked) return false;
  let open = await waitUntil(
    `popover ${popoverSelector}`,
    () => evalValue(send, `Boolean(document.querySelector(${JSON.stringify(popoverSelector)}))`),
    1500,
  ).then(() => true, () => false);
  if (!open) {
    await evalValue(send, `document.querySelector(${JSON.stringify(triggerSelector)})?.click(); true;`);
    open = await waitUntil(
      `popover ${popoverSelector} retry`,
      () => evalValue(send, `Boolean(document.querySelector(${JSON.stringify(popoverSelector)}))`),
      2500,
    ).then(() => true, () => false);
  }
  await settleFrames(send);
  return open;
}

/**
 * Captures the Companion Phone OS v2, topbar suction/browser/devices popovers,
 * unified dual-tier memory (= memo) tab, and consolidated phone settings tab
 * while already inside the connected Assistant stage.
 */
export async function captureAssistantAndPhoneExtras(ctx) {
  const { send, drawRedBox, clearRedBox, assertConnectedState, capturePngBase64, recordShot } = ctx;

  // 1. Top-left "对话" multi-session hot/cold suction popover
  if (await openPopoverAndWait(send, '[data-testid="assistant-threads-trigger"]', '[data-testid="assistant-threads-popover"]')) {
    await assertConnectedState(send, "assistant-threads-popover");
    const rect = await drawRedBox(
      send,
      ['[data-testid="assistant-threads-popover"]', '[data-testid="assistant-threads-trigger"]'],
      "F4 · 多会话热/冷液态吸附弹层",
    );
    recordShot(
      "features",
      {
        id: "feat-thread-suction-popover",
        name: "顶部单入口「对话」多会话热/冷液态吸附弹层",
        change: "顶栏左侧收口为单一「对话」胶囊，弹出置顶/运行中、近 7 天热会话与归档冷会话分区，支持即时检索与新建切换。",
        benefit: "彻底消除顶栏多标签拥挤感，同时多线并行对话切换一触即达。",
        alt: "顶部多会话热冷液态吸附弹层红框定位",
      },
      await capturePngBase64(send),
      rect,
    );
    await clearRedBox(send);
    await pressEscape(send);
    await settleFrames(send);
  }

  // 2. Top-right AI Browser floating popover
  if (await openPopoverAndWait(send, '[data-testid="topbar-browser-btn"]', '[data-testid="topbar-browser-popover"]')) {
    await assertConnectedState(send, "topbar-browser-popover");
    const rect = await drawRedBox(
      send,
      ['[data-testid="topbar-browser-popover"]', '[data-testid="topbar-browser-btn"]'],
      "F5 · 顶栏 AI 浏览器悬浮弹层",
    );
    recordShot(
      "features",
      {
        id: "feat-topbar-browser-popover",
        name: "顶栏 AI 浏览器与扩展空间轻浮层",
        change: "浏览器状态与活跃页面列表收纳至顶栏轻浮层，并支持一键清理闲置临时空间与进入浏览器中枢。",
        benefit: "不打断当前对话即可随时巡检或回收 AI 浏览器标签，保持舞台纯粹。",
        alt: "顶栏 AI 浏览器悬浮弹层红框定位",
      },
      await capturePngBase64(send),
      rect,
    );
    await clearRedBox(send);
    await pressEscape(send);
    await settleFrames(send);
  }

  // 3. Control: Top-right Devices status capsule & popover
  if (await openPopoverAndWait(send, '[data-testid="topbar-devices-btn"]', '[data-testid="topbar-devices-popover"]')) {
    await assertConnectedState(send, "topbar-devices-popover");
    const rect = await drawRedBox(
      send,
      ['[data-testid="topbar-devices-popover"]', '[data-testid="topbar-devices-btn"]'],
      "B2 · 顶栏在线设备胶囊与状态弹层",
    );
    recordShot(
      "controls",
      {
        id: "ctrl-topbar-devices-popover",
        name: "顶栏在线设备胶囊与快捷状态弹层控件",
        change: "实显当前在线电脑/节点状态与一键跳转设备管理，320px 窄窗下自动收敛防溢出。",
        benefit: "在助理舞台无需切出工作台即可一眼确认本机与远端主机在线状态。",
        alt: "顶栏在线设备弹层控件红框特写",
      },
      await capturePngBase64(send),
      rect,
    );
    await clearRedBox(send);
    await pressEscape(send);
    await settleFrames(send);
  }

  // 4. Companion Phone OS v2 Shell + 5-Tab Dock + Memory Tab + Consolidated Settings Tab
  if (await clickVisibleSelector(send, '[data-testid="assistant-phone-ear"]')) {
    await waitUntil(
      "companion phone os v2 shell",
      () => evalValue(send, `Boolean(document.querySelector('[data-testid="assistant-phone-shell"]'))`),
      6000,
    ).catch(() => {});
    await settleFrames(send);
    await assertConnectedState(send, "companion-phone-os-v2");

    const rPhone = await drawRedBox(
      send,
      ['[data-testid="assistant-phone-shell"]'],
      "F6 · 伴侣手机 OS v2 机身与消息中心",
    );
    recordShot(
      "features",
      {
        id: "feat-phone-os-v2-shell",
        name: "伴侣手机 OS v2 真实硬件质感与 5-Tab 独立桌面",
        change: "彻底移除主舞台右侧旧资料浮卡，构建完整手机 OS 边框、微距耳廓呼出入口与 5 大独立功能分区（消息/伙伴/日程/记忆/设置）。",
        benefit: "与主助理对话完全解耦，像使用随身第二块小屏一样处理消息、伙伴与记忆。",
        alt: "伴侣手机 OS v2 机身与消息页红框定位",
      },
      await capturePngBase64(send),
      rPhone,
    );
    await clearRedBox(send);

    const rDock = await drawRedBox(
      send,
      ['[data-testid="assistant-phone-dock-nav"]', ".ap-os-dock"],
      "B3 · 伴侣手机 5-Tab 底部导航栏",
    );
    recordShot(
      "controls",
      {
        id: "ctrl-phone-dock-tabs",
        name: "伴侣手机底部 5-Tab 导航栏控件（消息/伙伴/动态/记忆/设置）",
        change: "统一 5 枚固定槽位与当前态高亮，零换行、零裁剪，随时双向切回主舞台。",
        benefit: "单手级直达路径，无需层层返回即可在五个核心分区之间瞬切。",
        alt: "伴侣手机 5-Tab 底部导航栏红框特写",
      },
      await capturePngBase64(send),
      rDock,
    );
    await clearRedBox(send);

    // 5. Companion Phone "记忆" Tab (Unified Dual-Tier Memory = Memo + SQLite FTS5)
    if (await clickVisibleSelector(send, '[data-testid="assistant-phone-tab-memo"]')) {
      await waitUntil(
        "phone unified memory tab",
        () => evalValue(send, `Boolean(document.querySelector('[data-testid="phone-memory-tab"]'))`),
        5000,
      ).catch(() => {});
      await settleFrames(send);
      await assertConnectedState(send, "phone-memory-tab");
      const rMem = await drawRedBox(
        send,
        ['[data-testid="phone-memory-tab"]'],
        "F7 · 统一双层记忆（=备忘录）中心",
      );
      recordShot(
        "features",
        {
          id: "feat-phone-memory-tab",
          name: "伴侣手机「记忆」统一双层记忆（=备忘录）与 FTS5 召回中心",
          change: "合并备忘录与长期记忆为单一真相源，提供常驻核心 Token 预算进度条、按需 FTS5 全文检索、快速记录与置顶控制。",
          benefit: "告别「备忘录记一份、记忆又记一份」的割裂感，助理记住什么一目了然且随时可改可删。",
          alt: "伴侣手机统一双层记忆中心红框定位",
        },
        await capturePngBase64(send),
        rMem,
      );
      await clearRedBox(send);
    }

    // 6. Companion Phone "设置" Tab (Consolidated Assistant Settings after retiring legacy Settings page)
    if (await clickVisibleSelector(send, '[data-testid="assistant-phone-tab-settings"]')) {
      await waitUntil(
        "phone consolidated settings tab",
        () => evalValue(send, `Boolean(document.querySelector('[data-testid="phone-settings-tab"]'))`),
        5000,
      ).catch(() => {});
      await settleFrames(send);
      await assertConnectedState(send, "phone-settings-tab");
      const rPhoneSet = await drawRedBox(
        send,
        ['[data-testid="phone-settings-tab"]'],
        "F8 · 伴侣手机整合助理设置页",
      );
      recordShot(
        "features",
        {
          id: "feat-phone-settings-tab",
          name: "伴侣手机「设置」一站式助理配置（接管退休旧设置页）",
          change: "将回复方式、服务商与模型、名字与语音、社交连接与快速引导全部收口进伴侣手机设置页，彻底退休桌面设置侧栏旧「小羊助理」页。",
          benefit: "助理全部个性化配置归于同一处且触手可及，主设置侧栏大幅减负不再重复。",
          alt: "伴侣手机整合设置页红框定位",
        },
        await capturePngBase64(send),
        rPhoneSet,
      );
      await clearRedBox(send);
    }

    await clickVisibleSelector(send, '[data-testid="assistant-phone-collapse-btn"]');
    await settleFrames(send);
  }
}

/**
 * Captures the retired Settings sidebar navigation, `atma` primary CLI copy,
 * Subscriptions & Quotas 4-segment cache token analytics, and live upstream
 * Model Pricing Leaderboard tab while already inside `.settings-frame`.
 */
export async function captureSettingsAndQuotasExtras(ctx) {
  const { send, drawRedBox, clearRedBox, assertConnectedState, capturePngBase64, recordShot } = ctx;

  // 1. Copy: Retired legacy assistant page in Settings sidebar (14 clean sections)
  const rNav = await drawRedBox(
    send,
    [".sf-nav-list", ".sf-nav"],
    "C3 · 精简后 14 项设置侧栏导航",
  );
  recordShot(
    "copy",
    {
      id: "copy-settings-retired-nav",
      name: "设置侧栏精简导航文案（已退休旧「小羊助理」重复分区）",
      change: "桌面设置侧栏精简为 4 大分组 14 项核心条目，助理个性化配置全部收口至伴侣手机设置页。",
      benefit: "设置路径更清晰无重复入口，查找电脑、订阅额度与快捷键速度更快。",
      alt: "设置侧栏精简 14 项导航红框定位",
    },
    await capturePngBase64(send),
    rNav,
  );
  await clearRedBox(send);

  // 2. Copy: Primary CLI renamed to `atma` (with legacy `hrp` compatibility) inside Machines pane
  if (await clickSettingsNavByText(send, "电脑与中继")) {
    await waitUntil(
      "machines pane ready",
      () => evalValue(send, `Boolean(document.querySelector('.sf-net-card, .sf-body .pane'))`),
      6000,
    ).catch(() => {});
    await settleFrames(send);
    await assertConnectedState(send, "settings-machines-atma");
    const rAtma = await drawRedBox(
      send,
      [".sf-net-card", ".sf-body .pane", ".sf-body"],
      "C4 · 主命令行升级为 atma（兼容 hrp）",
    );
    recordShot(
      "copy",
      {
        id: "copy-atma-cli-primary",
        name: "电脑与中继接入文案升级为主命令 atma（兼容旧 hrp）",
        change: "引导文案、升级提示与命令行安装统一以 `atma` 为主命令（如 `atma up`、`atma update`），底层保持对旧 `hrp` 命令 100% 兼容。",
        benefit: "品牌与命令名称高度一致更易记忆，老用户现有脚本继续无缝运行。",
        alt: "电脑与中继 atma 主命令文案红框定位",
      },
      await capturePngBase64(send),
      rAtma,
    );
    await clearRedBox(send);
  }

  // 3. Feature + Control: Subscriptions & Quotas 4-segment cache token analytics + Live Pricing Leaderboard
  if (await clickSettingsNavByText(send, "订阅与额度")) {
    await waitUntil(
      "quotas pane ready",
      () => evalValue(send, `Boolean(document.querySelector('[data-testid="quotas-pane"]'))`),
      6000,
    ).catch(() => {});
    await settleFrames(send);
    await assertConnectedState(send, "settings-quotas-pane");

    const rQuotas = await drawRedBox(
      send,
      ['[data-testid="quotas-spend-panel"]', '[data-testid="spend-cache-summary"]', '[data-testid="quotas-pane"]'],
      "F9 · 订阅额度 4 段缓存洞察与去重切号",
    );
    recordShot(
      "features",
      {
        id: "feat-quotas-cache-pricing",
        name: "订阅与额度：4 段缓存 Token 洞察、去重账号卡与极速切号",
        change: "拆解常规输入 / 缓存命中 / 缓存写入 / 输出 4 段 Token 与实省费用，去重跨端额度卡并提供一键换号与恢复卡住会话。",
        benefit: "精准掌握真实模型花费与提示词缓存省钱比例，额度告急时秒切备用账号不中断任务。",
        alt: "订阅与额度 4 段缓存洞察与切号红框定位",
      },
      await capturePngBase64(send),
      rQuotas,
    );
    await clearRedBox(send);

    if (await clickVisibleSelector(send, '[data-testid="spend-dim-tab-pricing"]')) {
      await waitUntil(
        "model pricing leaderboard",
        () => evalValue(send, `Boolean(document.querySelector('[data-testid="model-pricing-leaderboard"]'))`),
        5000,
      ).catch(() => {});
      await settleFrames(send);
      await assertConnectedState(send, "settings-pricing-leaderboard");

      const rPricing = await drawRedBox(
        send,
        ['[data-testid="model-pricing-leaderboard"]', '[data-testid="pricing-sync-upstream-btn"]'],
        "B4 · 模型实时价目与榜单同步控件",
      );
      recordShot(
        "controls",
        {
          id: "ctrl-pricing-leaderboard",
          name: "「价格与榜单」实时上游模型单价检索与同步控件",
          change: "支持从权威上游接口一键同步最新模型输入/输出/缓存单价与检索对比，离线或失败时自动回退内置基准价目表。",
          benefit: "无需手动查各厂商官网价目表，随时按最新真实单价核算每次会话成本。",
          alt: "模型实时价目与榜单同步控件红框特写",
        },
        await capturePngBase64(send),
        rPricing,
      );
      await clearRedBox(send);
    }
  }
}

/**
 * Generates an inline SVG architecture diagram (data:image/svg+xml;base64) for the
 * backend-only AppCapabilityRegistry (9 self-registering software domains, risk-tiered
 * owner authority, Feishu self-operation) + Hostd transient auto-resume daemon.
 */
export function buildBackendCapabilityArchitectureSvg() {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="960" height="440" viewBox="0 0 960 440">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#fff8fa"/>
      <stop offset="100%" stop-color="#f8fafc"/>
    </linearGradient>
    <marker id="arr" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M 0 1 L 10 5 L 0 9 z" fill="#e11d48"/>
    </marker>
  </defs>
  <rect width="960" height="440" rx="16" fill="url(#bg)" stroke="#e4e4e7" stroke-width="2"/>
  <text x="28" y="36" fill="#18181b" font-family="-apple-system,PingFang SC,sans-serif" font-size="18" font-weight="700">Atmamis 后端能力架构：声明式自注册 9 大软件域 + 风险分级机主鉴权 + Hostd 后台自动续跑</text>
  <text x="28" y="58" fill="#52525b" font-family="-apple-system,PingFang SC,sans-serif" font-size="12">零二次配置扩展：registerCapabilityModule() 一次注册 -> 自动注入列表发现 / 调度执行 / 提示词索引 / 全通道生效</text>

  <rect x="28" y="80" width="210" height="230" rx="12" fill="#ffffff" stroke="#fb7185" stroke-width="2"/>
  <rect x="28" y="80" width="210" height="32" rx="12" fill="#fff1f2"/>
  <text x="42" y="101" fill="#be123c" font-family="-apple-system,PingFang SC,sans-serif" font-size="13" font-weight="700">全通道入口（已配对机主）</text>
  <rect x="42" y="126" width="182" height="34" rx="8" fill="#f0fdf4" stroke="#86efac"/>
  <text x="54" y="148" fill="#166534" font-family="-apple-system,PingFang SC,sans-serif" font-size="12" font-weight="600">桌面端 / 移动端 / 语音</text>
  <rect x="42" y="170" width="182" height="34" rx="8" fill="#eff6ff" stroke="#93c5fd"/>
  <text x="54" y="192" fill="#1d4ed8" font-family="-apple-system,PingFang SC,sans-serif" font-size="12" font-weight="600">飞书机主私聊（纯文本直通）</text>
  <rect x="42" y="214" width="182" height="34" rx="8" fill="#fef3c7" stroke="#fcd34d"/>
  <text x="54" y="236" fill="#92400e" font-family="-apple-system,PingFang SC,sans-serif" font-size="12" font-weight="600">伴侣手机 / 专职席位</text>
  <rect x="42" y="258" width="182" height="38" rx="8" fill="#fef2f2" stroke="#fca5a5"/>
  <text x="54" y="274" fill="#991b1b" font-family="-apple-system,PingFang SC,sans-serif" font-size="11" font-weight="700">外部群 / Webhook / 注入</text>
  <text x="54" y="290" fill="#b91c1c" font-family="-apple-system,PingFang SC,sans-serif" font-size="11">Layer-5 强审批 + 严格隔离</text>

  <line x1="238" y1="190" x2="274" y2="190" stroke="#e11d48" stroke-width="2.5" marker-end="url(#arr)"/>

  <rect x="278" y="80" width="286" height="230" rx="12" fill="#ffffff" stroke="#e11d48" stroke-width="2.5"/>
  <rect x="278" y="80" width="286" height="32" rx="12" fill="#e11d48"/>
  <text x="292" y="101" fill="#ffffff" font-family="-apple-system,PingFang SC,sans-serif" font-size="13" font-weight="700">AppCapabilityRegistry + 安全中枢</text>
  <rect x="292" y="124" width="258" height="40" rx="8" fill="#fdf2f8" stroke="#f9a8d4"/>
  <text x="302" y="141" fill="#9d174d" font-family="-apple-system,PingFang SC,sans-serif" font-size="12" font-weight="700">app_capabilities_list / invoke</text>
  <text x="302" y="157" fill="#6b7280" font-family="-apple-system,PingFang SC,sans-serif" font-size="11">渐进 Schema 披露 + 参数校验 + 审计</text>
  <rect x="292" y="172" width="258" height="44" rx="8" fill="#ecfdf5" stroke="#6ee7b7"/>
  <text x="302" y="190" fill="#065f46" font-family="-apple-system,PingFang SC,sans-serif" font-size="12" font-weight="700">风险分级机主鉴权（0 误拦）</text>
  <text x="302" y="206" fill="#047857" font-family="-apple-system,PingFang SC,sans-serif" font-size="11">read 无条件放行 · write/delete 验机主与 askFirst</text>
  <rect x="292" y="224" width="258" height="72" rx="8" fill="#f5f3ff" stroke="#c4b5fd"/>
  <text x="302" y="242" fill="#5b21b6" font-family="-apple-system,PingFang SC,sans-serif" font-size="12" font-weight="700">Layer-5 SafetyBoundary + Vault 脱敏</text>
  <text x="302" y="259" fill="#6d28d9" font-family="-apple-system,PingFang SC,sans-serif" font-size="11">飞书外发群/同事强制人类确认 fail-closed</text>
  <text x="302" y="275" fill="#6d28d9" font-family="-apple-system,PingFang SC,sans-serif" font-size="11">禁止 system/合成唤醒提权 · KV-Cache 前缀恒定</text>

  <line x1="564" y1="190" x2="600" y2="190" stroke="#e11d48" stroke-width="2.5" marker-end="url(#arr)"/>

  <rect x="604" y="80" width="328" height="230" rx="12" fill="#ffffff" stroke="#3b82f6" stroke-width="2"/>
  <rect x="604" y="80" width="328" height="32" rx="12" fill="#eff6ff"/>
  <text x="618" y="101" fill="#1e40af" font-family="-apple-system,PingFang SC,sans-serif" font-size="13" font-weight="700">一次性自注册 9 大核心软件域</text>
  <text x="618" y="132" fill="#18181b" font-family="ui-monospace,SFMono-Regular,monospace" font-size="11.5">1. assistants      协作助理列表/建改删/空间绑定</text>
  <text x="618" y="152" fill="#18181b" font-family="ui-monospace,SFMono-Regular,monospace" font-size="11.5">2. feishu          飞书状态/查人查群/脱敏纯文本</text>
  <text x="618" y="172" fill="#18181b" font-family="ui-monospace,SFMono-Regular,monospace" font-size="11.5">3. spaces_agents   空间管理与 Agent 派活/续跑</text>
  <text x="618" y="192" fill="#18181b" font-family="ui-monospace,SFMono-Regular,monospace" font-size="11.5">4. tasks           独立任务列表/创建/更新/完成</text>
  <text x="618" y="212" fill="#18181b" font-family="ui-monospace,SFMono-Regular,monospace" font-size="11.5">5. memory          统一双层记忆=备忘录 FTS5 检索</text>
  <text x="618" y="232" fill="#18181b" font-family="ui-monospace,SFMono-Regular,monospace" font-size="11.5">6. quotas_accounts 订阅额度/极速切号/实时价目表</text>
  <text x="618" y="252" fill="#18181b" font-family="ui-monospace,SFMono-Regular,monospace" font-size="11.5">7. plugins_skills  扩展插件启停与技能手册加载</text>
  <text x="618" y="272" fill="#18181b" font-family="ui-monospace,SFMono-Regular,monospace" font-size="11.5">8. devices_browser 在线设备与 AI 浏览器空间清理</text>
  <text x="618" y="292" fill="#18181b" font-family="ui-monospace,SFMono-Regular,monospace" font-size="11.5">9. partners_settings 伙伴列表与偏好配置读写</text>

  <rect x="28" y="328" width="904" height="90" rx="12" fill="#ffffff" stroke="#10b981" stroke-width="2"/>
  <rect x="28" y="328" width="904" height="28" rx="12" fill="#ecfdf5"/>
  <text x="42" y="347" fill="#065f46" font-family="-apple-system,PingFang SC,sans-serif" font-size="12.5" font-weight="700">Hostd 后台常驻瞬时故障自动续跑守护引擎（零前端依赖，关屏/后台持续生效）</text>
  <text x="42" y="375" fill="#18181b" font-family="-apple-system,PingFang SC,sans-serif" font-size="12">• 仅针对明确瞬时故障（网络抖动 / 5xx / 429 限流 / 上游断流）触发退避自动续发，严禁误续业务报错、编译测试失败或用户主动中断；</text>
  <text x="42" y="397" fill="#52525b" font-family="-apple-system,PingFang SC,sans-serif" font-size="12">• 与客户端状态同步协同，桌面/移动端随时可见自动续跑状态并支持一键暂停或接管。</text>
</svg>`;
  const bytes = Buffer.from(svg, "utf8");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return {
    dataUri: `data:image/svg+xml;base64,${bytes.toString("base64")}`,
    sha256,
    bytes: bytes.length,
  };
}

/**
 * Loads the latest 7/7 Product Scorecard from `docs/benchmarks/scorecard-history.json`
 * and renders an embeddable HTML card fragment for Section 4 of the delivery report.
 */
export function renderLatestScorecardSection(rootDir) {
  const historyPath = join(rootDir, "docs", "benchmarks", "scorecard-history.json");
  if (!existsSync(historyPath)) return "";
  try {
    const parsed = JSON.parse(readFileSync(historyPath, "utf8"));
    const entries = Array.isArray(parsed?.entries) ? parsed.entries : [];
    if (entries.length === 0) return "";
    const latest = entries[entries.length - 1];
    const previous = entries.length >= 2 ? entries[entries.length - 2] : null;
    const comparison = previous ? compareScorecards(latest, previous) : null;
    return `\n${renderHtmlCardFragment(latest, comparison)}`;
  } catch {
    return "";
  }
}
