# Atmamis 产品多维量化评分与 Trace 基准规范（`pnpm verify:scorecard`）

此评分卡用于分项诊断，不是发布许可。发布前须执行 [成对质量门禁](quality-gate.md)。

本文档定义 Atmamis（Herdr Pocket）固定 7 维产品质量量化打分体系、Chromium Trace 采集归因口径、历史版本环比 Delta 计算规则与命令行用法。所有分值均来自真实编译产物、真实无头 Chromium CDP 与真实进程/契约实测，**严禁编造假分或硬编码结果**。

---

## 1. 固定 7 维权重与总分归一化规则

| 维度 | 权重 | 评测核心 | 数据来源 |
|------|------|----------|----------|
| **D1 · 性能与 Trace** | **20%** | 首绘就绪耗时、视图切换 P95、Long Task (>50ms)、TBT、主线程 FPS、Chrome Trace Top 5 慢事件归因、`hostd` 空载/合成负载事件循环 P99 延迟 | 真 Headless Chromium CDP (`Tracing.start` + `Performance.getMetrics`) + 隔离 `hostd` 进程 (`monitorEventLoopDelay`) |
| **D2 · 内存与后台克制** | **20%** | 多视图切换归位并双次 GC 后的 `JSHeapUsedSize` / DOM `Nodes` / `JSEventListeners` 净增量、前端首屏 JS+CSS gzip 体积与懒加载拆包占比、`hostd` 空载 RSS | 真 Headless Chromium CDP (`HeapProfiler.collectGarbage` + `Performance.getMetrics`) + `apps/desktop/dist/assets` 实测 gzip + 隔离 `hostd` 进程 RSS |
| **D3 · UX 交互与零遮挡** | **15%** | 宽屏 (`1440x900`) + 窄屏 (`960x720`) × 明/暗双主题实测可见交互控件零裁剪率、`elementFromPoint` 零遮挡率、零水平滚动溢流、零 console/pageerror | 真 Headless Chromium 4 宫格实测 |
| **D4 · 设计规范与品牌纯净** | **15%** | `docs/design/ui-component-rules.md` Pocket 原语合规（零原生 `<select>` / `<input type="checkbox">` / `window.confirm`）、UI 零 Emoji、品牌纯净守卫、零 GPU 违规 `background-position` 关键帧动画、明暗双主题 CSS 令牌完整度 | 静态源码扫描 + `brand-hygiene-watchdog.mjs` + Chromium 运行时 `getComputedStyle` |
| **D5 · 架构与模块化健康度** | **15%** | 超 800 行巨石文件数与累计超限行数、文件体积棘轮合规、Desktop vs Mobile `src/lib` 5 行归一化重复度、`hygiene.mjs` 6 项核心门禁通过率 | `file-size-ratchet.mjs` + 跨端重复度分析 + `hygiene.mjs` 实测函数 |
| **D6 · 领域可靠性与安全边界** | **10%** | 协议线缆/AEAD 加密、SemVer/行差分/斜杠 PBT、浏览器坐标/鉴权不可绕过 PBT、`hostd` 凭证隔离、双平面客户端生命周期、WebRTC RPC 白名单一致性与防泄漏扫描 | `node --test --test-concurrency=2` 实跑 6 组核心契约套件 + `scanTrackedFilesForLeaks` |
| **D7 · AI 能力与拟人度** | **5%** | 真实多步执行、AI 浏览器、OpenCU 与反 AI 味拟人度基准通过率 | `--with-ai-bench` 实跑 `run-benchmarks.mjs`，或读取实跑存档 `dist/benchmarks/latest.json` |

### 缺失维度诚实归一化（绝不造假）

- 当某维度（例如默认快跑模式下未传入 `--with-ai-bench` 且不存在实跑存档的 **D7**，或显式传入 `--skip-browser` 的 **D3**）未实测时，其状态明确记为 `skipped`、分值为 `null`（展示为 `N/A`）。
- 加权总分**仅对 `status === "measured"` 的维度按原始权重重新归一化求和**：

$$\text{Composite} = \frac{\sum_{i \in \text{measured}} w_i \cdot s_i}{\sum_{i \in \text{measured}} w_i}$$

- 报告头部与 HTML 卡片明确标出 `已测权重 / 100%` 及被跳过的维度 ID，绝不用默认分或占位分填充未测项。

### 等级划分

| 等级 | 区间 | 语义 |
|------|------|------|
| **S** | `>= 92.0` | 极致标杆 |
| **A** | `84.0 – 91.9` | 优秀稳健 |
| **B** | `74.0 – 83.9` | 良好可用 |
| **C** | `62.0 – 73.9` | 存在短板 |
| **D** | `< 62.0` | 急需治理 |

---

## 2. 各维度子指标评分阈值与工程依据

所有常量集中维护在 `scripts/verify/scorecard/rubric.mjs` 的 `SCORING_THRESHOLDS`：

### D1 · 性能与 Trace（20%）
- **Desktop 首绘就绪耗时（20%）**：理想 `<= 1200ms`（100 分），下限 `5000ms`（0 分）
- **视图切换交互 P95（20%）**：理想 `<= 120ms`（100 分），下限 `900ms`（0 分）
- **Chrome Trace Long Task (>50ms) 次数（15%）**：理想 `0 次`（100 分），下限 `15 次`（0 分）
- **主线程总阻塞时间 TBT（15%）**：理想 `<= 150ms`（100 分），下限 `1500ms`（0 分）
- **主线程渲染帧率 FPS（10%）**：理想 `>= 55fps`（100 分），下限 `20fps`（0 分）
- **`hostd` 空载事件循环 P99（10%）**：理想 `<= 15ms`（100 分），下限 `120ms`（0 分）
- **`hostd` 合成负载事件循环 P99（10%）**：理想 `<= 30ms`（100 分），下限 `200ms`（0 分）

### D2 · 内存与后台克制（20%）
- **多视图切回双次 GC 后 JS Heap 净增长（25%）**：理想 `<= 8MB`（100 分），下限 `80MB`（0 分）
- **多视图切回后 DOM 节点净增长（15%）**：理想 `<= 200`（100 分），下限 `4000`（0 分）
- **多视图切回后 JS 事件监听器净增长（15%）**：理想 `<= 40`（100 分），下限 `800`（0 分）
- **前端首屏 JS+CSS gzip 体积（20%）**：理想 `<= 350KB`（100 分），下限 `3500KB`（0 分）
- **前端 JS 懒加载拆包占比（10%）**：理想 `>= 45%`（100 分），下限 `0%`（0 分）
- **`hostd` 空载常驻 RSS（15%）**：理想 `<= 90MB`（100 分），下限 `350MB`（0 分）

### D3 · UX 交互与零遮挡（15%）
- **可见控件零裁剪率（35%）**：`100%` 得 100 分，`85%` 及以下得 0 分
- **可见控件中心 `elementFromPoint` 零遮挡率（35%）**：`100%` 得 100 分，`85%` 及以下得 0 分
- **零水平滚动溢流（15%）**：每个溢流视口单元格扣 `25` 分
- **零 Console / PageError / HTTP >= 400（15%）**：每条报错扣 `20` 分

### D4 · 设计规范与品牌纯净（15%）
- **Pocket 原语合规（25%）**：每处原生 `<select>` / `<input type="checkbox|radio|range|color|date">` / `window.confirm|alert|prompt` 扣 `15` 分
- **UI 文案零 Emoji（20%）**：每处违规扣 `4` 分（上限扣 100 分）
- **品牌纯净守卫（25%）**：每处 `brand-hygiene-watchdog` 违规扣 `25` 分
- **零 GPU 违规 `background-position` 关键帧动画（15%）**：每个违规 `@keyframes` 扣 `15` 分
- **明暗双主题 CSS 令牌完整度（15%）**：核验 12 个核心令牌（`--page`、`--surface`、`--surface-2`、`--divider`、`--line-pink`、`--ink`、`--muted`、`--faint`、`--primary`、`--accent-soft`、`--accent-text`、`--ring-focus`）在 Light/Dark 下的定义与极性区分，`100%` 得 100 分，`60%` 及以下得 0 分

### D5 · 架构与模块化健康度（15%）
- **生产源码 `<= 800` 行达标率（25%）**：`100%` 得 100 分，`70%` 及以下得 0 分
- **超 800 行巨石累计超限行数（25%）**：理想 `0 行`（100 分），下限 `400,000 行`（0 分）
- **文件体积棘轮零越限（15%）**：每处越限扣 `25` 分
- **Desktop vs Mobile 核心库重复度（20%）**：理想 `<= 5%`（100 分），下限 `60%`（0 分）
- **`hygiene.mjs` 6 项核心门禁通过率（15%）**：`通过项 / 6 * 100`

### D6 · 领域可靠性与安全边界（10%）
- **6 组核心领域契约套件通过率（70%）**：`通过套件 / 总套件 * 100`
- **敏感凭据/私网路径零泄漏（20%）**：每处泄漏扣 `30` 分
- **快检总耗时（10%）**：理想 `<= 15s`（100 分），下限 `90s`（0 分）

### D7 · AI 能力与拟人度（5%）
- **真实基准通过率（100%）**：`run-benchmarks.mjs` 实测 `passed / total * 100`；未实测时标记 `skipped` 且不计入总分分母。

---

## 3. Chrome Trace 归因与文件存放约定

- Chromium CDP 采样期间自动开启 `Tracing.start`（采集 `devtools.timeline`、`blink.user_timing`、`v8.execute`），并将原始 Chrome Trace JSON 落盘至 `--trace-dir`（默认 `dist/scorecard/`，已被 `.gitignore` 忽略，**绝不污染 Git 工作区**）。
- 可直接将落盘的 `desktop-trace-*.json` 拖入 Chrome DevTools Performance 面板逐帧剖析。
- 报告自动聚合 Top 5 慢事件（`EvaluateScript`、`FunctionCall`、`Layout`、`UpdateLayoutTree`、`Paint`、`MajorGC` 等）并给出归因来源与耗时。

---

## 4. CLI 常用命令

```sh
# 1. 标准运行（打印 Markdown 7 维评分表 + Trace Top 5 + 下版优化导向，自动与历史上一版对比 Delta）
pnpm verify:scorecard

# 2. 运行并写入版本历史账本 docs/benchmarks/scorecard-history.json
node scripts/verify/product-scorecard.mjs --record

# 3. 导出 JSON / Markdown / 自包含 HTML 报告与可嵌入交付报告的 HTML 卡片片段
node scripts/verify/product-scorecard.mjs \
  --compare docs/benchmarks/scorecard-history.json \
  --json dist/scorecard/latest.json \
  --markdown dist/scorecard/latest.md \
  --html dist/scorecard/latest.html \
  --html-fragment dist/scorecard/card.html \
  --trace-dir .artifacts/scorecard

# 4. 包含 D7 真实 AI 能力与拟人度全套基准（耗时较长）
node scripts/verify/product-scorecard.mjs --with-ai-bench --record
```
