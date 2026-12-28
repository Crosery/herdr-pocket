# Atmamis 品牌过渡与 `atma` ↔ `hrp` CLI 兼容迁移指南

本文档定义产品向 **Atmamis** 品牌升级过程中的三阶段兼容策略，确保既有 **Herdr Pocket** 用户、脚本、Agent 工作流与守护进程零中断、零配置丢失。

---

## 1. Phase 1（当前阶段）：双入口同核 + 配置零丢失兼容

### 1.1 命令入口 100% 等价
- 安装脚本（`scripts/install-host.sh`、`scripts/install-host.ps1`）与 `@herdr-pocket/hostd` 的 `bin` 字段同时提供三个完全等价的命令入口：
  - `atma`（Atmamis 新主命令）
  - `hrp`（既有短命令，持续长期保留）
  - `herdr-pocket`（既有全名兼容别名）
- 三个命令指向同一个 `apps/hostd/src/cli.ts`、同一个本机守护进程（`hostd`）与同一份配置文件。所有子命令（`where`、`split`、`tab rebalance`、`agents ...`、`tasks ...`、`cu ...`、`plugin browser ...`、`status`、`update`、`skill sync` 等）与退出码（`0`/`1`/`2`/`4`）完全一致。
- 通过 `apps/hostd/src/cliBrand.ts` 自动识别实际调用命令名（`HRP_INVOKED_AS` 优先，其次 `process.argv[1]`）：
  - 以 `hrp` / `herdr-pocket` 调用时，帮助文本、JSON 字段（如 `cli: "hrp"`、`bin: "hrp"`）及错误建议 100% 保持原契约不变，同时在 `aliases` 中声明 `["atma", "herdr-pocket"]`。
  - 以 `atma` 调用时，帮助文本、`usage`、错误建议（`next` / `Hint` / `Example`）与 `bin` / `cli` 字段自动回显 `atma`，`aliases` 声明 `["hrp", "herdr-pocket"]`。

### 1.2 配置与状态路径优先级（老用户零迁移丢失）
`packages/update/src/paths.ts` 与安装脚本采用完全一致的路径解析顺序：

| 优先级 | 配置目录（`configDir`） | 状态目录（`stateDir`） | 说明 |
| :--- | :--- | :--- | :--- |
| 1（最高） | `HERDR_POCKET_HOME` | `HERDR_POCKET_STATE` | 显式设置时始终优先生效，覆盖一切别名与默认路径 |
| 2（老用户保护） | `~/.config/herdr-pocket`（Win: `%APPDATA%\herdr-pocket`） | `~/.local/state/herdr-pocket`（Win: `%LOCALAPPDATA%\herdr-pocket`） | 当老配置目录已存在 `hostd.json` 或 `config.json`（或老状态目录已存在）时，即使额外设置了 `ATMA_HOME` / `ATMAMIS_HOME`，也优先沿用既有配置，防止误丢设备注册凭据与偏好设置 |
| 3（新环境别名） | `ATMA_HOME` → `ATMAMIS_HOME` | `ATMA_STATE` → `ATMAMIS_STATE` | 仅当老变量未设置且老目录无现存配置/状态时生效 |
| 4（默认值） | `~/.config/herdr-pocket`（Win: `%APPDATA%\herdr-pocket`） | `~/.local/state/herdr-pocket`（Win: `%LOCALAPPDATA%\herdr-pocket`） | 无任何环境变量时的稳定默认路径 |

> **安全建议**：已有设备若想主动迁移到自定义新目录，请先备份并迁移 `hostd.json` 与 `config.json`，再设置 `HERDR_POCKET_HOME` 或清空老目录后使用 `ATMA_HOME`。

---

## 2. Phase 2（后续阶段）：展示层与品牌体验过渡

- 客户端（桌面端、移动端、鸿蒙端、官网）逐步引入 **Atmamis** 展示名、品牌视觉与双语帮助文档。
- CLI 帮助页、安装向导及 Agent Skill 索引同步展示 `atma` 示例，同时在可预见的全部小版本周期内保留 `hrp` 与 `herdr-pocket` 零警告兼容。
- 提供显式、可逆的交互式配置迁移工具（仅在用户主动触发时执行，永不在后台静默搬移凭据或重置设备 ID）。

---

## 3. Phase 3（严格隔离边界）：永不破坏线缆与发布兼容的标识

在未执行主版本（Major）跨端协调与双轨发布前，以下底层标识符**严格冻结、不得单边修改**：

1. **Workspace 与发布包名**：`@herdr-pocket/protocol`、`@herdr-pocket/relay`、`@herdr-pocket/hostd`、`@herdr-pocket/update`。
2. **发布仓库与产物归档**：GitHub `RELEASE_REPO`（`Crosery/herdr-pocket`）、发布包文件名（`herdr-pocket-<version>.tar.gz`）与 `SHA256SUMS` 校验清单。
3. **系统后台服务名**：macOS `launchd` 标签 `com.herdr-pocket.hostd`、Linux `systemd --user` 单元 `herdr-pocket-hostd.service`、Windows 后台服务与默认安装目录 `%LOCALAPPDATA%\Programs\herdr-pocket`。
4. **移动端与桌面端应用 ID**：Android `packageId`、iOS / macOS Bundle ID 与 Tauri 应用数据目录标识。
5. **线缆协议与本地控制面**：WebSocket / WebRTC 协议帧格式、本地控制 Socket / Named Pipe 地址规则与既有默认配置路径 `~/.config/herdr-pocket`。

---

## 4. 常用命令对照速查

| 场景 | Atmamis 命令 | Herdr Pocket 兼容命令 |
| :--- | :--- | :--- |
| 查看总览 / 帮助 | `atma` / `atma --help` | `hrp` / `hrp --help` |
| 查看连接与守护进程状态 | `atma status --json` | `hrp status --json` |
| 查看机器可读能力树 | `atma capabilities --json` | `hrp capabilities --json` |
| 空间定位与分屏 | `atma where` / `atma split --panes 4` | `hrp where` / `hrp split --panes 4` |
| Agent 协同与只读回看 | `atma agents list` / `atma agents read <ptr>` | `hrp agents list` / `hrp agents read <ptr>` |
| 插件（AI 浏览器 / OpenCU） | `atma plugin browser status` / `atma cu doctor` | `hrp plugin browser status` / `hrp cu doctor` |
| 更新与版本检查 | `atma update` / `atma --version` | `hrp update` / `hrp --version` |
