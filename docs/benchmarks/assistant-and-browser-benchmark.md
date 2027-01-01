# 私人助理、AI 浏览器与 OpenCU 真实任务能力 Benchmark 规范

发版统一运行 [成对质量门禁](quality-gate.md)。以下专项是其中的一部分，不可单独放行。

本目录沉淀 Atmamis 面向**真实复杂任务**的持续迭代能力基准（Benchmark），用于检验现有框架、工具预算与提示词是否能高质量完成端到端真实任务，而不是停留在温和单测。

## 一、为什么必须做这套 Benchmark

实机使用中暴露出三类典型架构缺陷：
1. **短执行 / 过早截断**：固定 `TEXT_TOOL_ROUNDS = 12` 导致访问多窗口交互网站或动态信息流时，第 11 步就被强制注入「这是最后一次查看」，模型被迫看两个窗口就中途放弃。
2. **看一眼就撤（SPA 骨架误判）**：动态信息流（如社交网站）首次快照尚未完成异步渲染，模型未等待/滚动便草率回报「没内容」。
3. **非人话 / AI 味与合规免责腔**：缺少基于公开拟人评测标准的反套话约束与对照示例，模型高频输出「这是个人分享，我没验证是否有效」「这是广告说法」「不能说已经看遍了整个网站」「我只停在第一次加载，确实做得不够」等机械审计腔。

## 二、评测维度与公开标准依据

本基准综合参考 **CharacterEval**（角色一致性、对话自然度、情感共情、任务推进）与 **EQ-Bench Anti-Slop**（套话密度、句长突发性/方差、反机械模板）指标，通过 `apps/relay/src/assistant/humanLikeness.ts` 固化可复现评分（0–100）：

| 维度 | 检查项 | 阻断阈值 |
| --- | --- | --- |
| AI 套话密度 | 官腔过渡词（值得注意的是/综上所述/总体而言/赋能等）、客服腔收尾 | 命中扣 12–16 分 |
| 反免责腔 | 法务免责标签（我没验证是否有效/这是广告说法/不能说已经看遍） | 命中即直接判 FAIL |
| 反半途而废腔 | 还没把整个站看完 / 还没逐个读到 | 命中即直接判 FAIL |
| 自我审计腔 | 机械检讨报告式道歉 | 命中扣 18 分 |
| 句式节奏方差 | 连续 4 句以上句长变异系数 CV < 0.16 或日常汇报机械列表占比 > 65% | 命中扣 10–12 分 |
| 人设一致性 | 禁用 emoji、禁止自称 AI/助理、禁止主人/老板/您 | 命中即阻断 |

## 三、基准套件清单（共 13 套，全部由 `scripts/verify/run-benchmarks.mjs` 统一执行）

### 3.1 端到端基准套件（8 套 `tests/e2e/*.bench.test.ts`）

1. `tests/e2e/ai-browser-real-world.bench.test.ts`（`ai-browser-real-world`）：真实无头 Chromium + `AiBrowserEngine` 端到端基准（桌面式多窗口整站 6 窗口全遍历、异步骨架社交信息流等待与无限滚动、多步筛选与表单提交）。
2. `tests/e2e/opencu-workflow.bench.test.ts`（`opencu-workflow`）：`ComputerUseEngine` 多步桌面操控、工具别名规范化、TCC 权限中文诊断与 64 并发急停隔离。
3. `tests/e2e/assistant-deep-execution-and-human-likeness.bench.test.ts`（`assistant-deep-and-human`）：真实 `Assistant` 引擎 22 步整站深度探索不中断、动态轮次扩张（12 → 36）、3 次同参死循环熔断、16 场景自办 vs 派活路由、CharacterEval + EQ-Bench 拟人自然度正反黄金样本验收。
4. `tests/e2e/task-completion-lifecycle.bench.test.ts`（`task-completion-lifecycle`）：任务完成自动划掉全链路、404 容错与零误判防线基准（36 场景）。
5. `tests/e2e/social-multichannel-autonomy.bench.test.ts`（`social-multichannel-autonomy`）：多渠道社交自主运行、实时活动监控、阶梯换渠追联与从助理四态裁决基准（5 大真机场景）。
6. `tests/e2e/plugin-sdk-and-media-composition.bench.test.ts`（`plugin-sdk-and-media-composition`）：插件 SDK v1 全量契约（15 插件）、生图/生视频（含完整 ISO BMFF `ftyp`+`moov`+`mdat` 可播放 MP4 与 Range 206）/表情包跨插件 HTTP 联动，以及 SSRF/XSS/密钥脱敏/递归熔断红队安全基准。
7. `tests/e2e/feishu-scenario-multibot.bench.test.ts`（`feishu-scenario-multibot`）：飞书多助理独立建号/漂移同步、纯模型共享仲裁与话题内双通路防环接力基准（B1–B5 真实传输）。
8. `tests/e2e/t077-human-factual-copy-and-commitments.bench.test.ts`（`human-factual-copy-and-commitments`）：未核实/未取消真实存储事实文案与禁止工程黑话/内部工具名外露基准（Anti-Slop 永久门禁）。

### 3.2 专项实景闭环基准（5 套 `scripts/verify/bench-*.mjs`）

9. `scripts/verify/bench-v0346b19-project-progress.mjs`（`project-progress-roundtrip`）：进度直聊、项目管理与单次接力（回环 HTTP/SQLite/WS/主机/临时 Git 仓库 + 受控终端）。
10. `scripts/verify/bench-v0346b19-acp-recovery.mjs`（`acp-recovery-roundtrip`）：本地 ACP 会话自动恢复（多轮、进程重启、坏缓存与拒绝重派）。
11. `scripts/verify/bench-v0346b19-room-live.mjs`（`room-live-roundtrip`）：直聊与群聊增量（双查看端、断线补读、单次尝试边界和停止）。
12. `scripts/verify/bench-v0346b19-image-delivery.mjs`（`image-chat-delivery`）：生图、改图与上传复核（真实聊天入口、原文件、失败回执与重启回读）。
13. `scripts/verify/bench-adaptive-problem-solving.mjs`（`adaptive-problem-solving`）：通用自适应策略切换与主动检索容错基准（6 场景）。

## 四、运行与持续迭代方式

```sh
node scripts/verify/run-benchmarks.mjs
node scripts/verify/run-benchmarks.mjs --json dist/benchmarks/latest.json
```

每次真实使用中发现新的短执行、浏览器交互失败、OpenCU 卡点或 AI 味话术，都必须先追加为本目录中的永久基准场景，再迭代框架与提示词直至全部通过。
