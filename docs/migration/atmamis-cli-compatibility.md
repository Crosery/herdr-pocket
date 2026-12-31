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
`packages/update/src/paths.ts`、Rust 桌面端与安装脚本采用一致的双读兼容策略：

| 类别 | 新默认路径 | 环境变量（优先 → 兼容） | 老用户升级行为 |
| :--- | :--- | :--- | :--- |
| **配置目录（`configDir`）** | `~/.config/atmamis`（Win: `%APPDATA%\atmamis`） | `ATMAMIS_HOME` → `HERDR_POCKET_HOME` | 首次启动若新目录不存在而旧 `~/.config/herdr-pocket`（Win: `%APPDATA%\herdr-pocket`）存在，自动**复制迁移**到新目录并保留旧目录不删除 |
| **状态目录（`stateDir`）** | `~/.local/state/atmamis`（Win: `%LOCALAPPDATA%\atmamis`） | `ATMAMIS_STATE` → `HERDR_POCKET_STATE` | 若旧 `~/.local/state/herdr-pocket`（Win: `%LOCALAPPDATA%\herdr-pocket`）已存在则**直接沿用**，不做迁移 |
| **其他环境变量** | `ATMAMIS_*`（如 `ATMAMIS_MIRROR`、`ATMAMIS_UPDATE_CHECK`、`ATMAMIS_REPO`、`ATMAMIS_AUTO_UPGRADE`） | `ATMAMIS_*` 优先，回退 `HERDR_POCKET_*` | 既有脚本或 shell profile 中设置的 `HERDR_POCKET_*` 继续生效 |

> **安全建议**：已有设备若想主动切换自定义目录，请先备份 `hostd.json` 与 `config.json` 再设置 `ATMAMIS_HOME`（旧变量 `HERDR_POCKET_HOME` 同样有效）。

---

## 2. Phase 2（当前已落地）：展示层、服务名与发布产物统一

- **品牌展示与桌面产物**：多端应用、官网与控制台统一展示 **Atmamis**，GitHub Release 标题为 `Atmamis X.Y.Z`。
- **系统后台服务名**：安装脚本切换至新服务名并在升级时自动清理旧服务名：
  - macOS launchd：`com.atmamis.hostd`（清理旧 `com.herdr-pocket.hostd`）
  - Linux systemd：`atmamis-hostd.service` / `atmamis-relay.service`（清理旧 `herdr-pocket-hostd.service` / `herdr-pocket-relay.service`）
  - Windows 开机项：`Atmamis`（清理旧开机项）
- **发布产物与容器镜像**：发布文件命名统一为 `atmamis-X.Y.Z.tar.gz`、`atmamis-X.Y.Z-android-arm64.apk`、`atmamis-X.Y.Z-macos-arm64.dmg` 等，容器镜像为 `ghcr.io/<owner>/atmamis-relay`；更新器同时兼容新旧两种命名，保证老客户端原地升级。

---

## 3. Phase 3（严格隔离边界）：永不破坏升级与兼容的底层标识

以下底层技术标识保持不变，避免破坏原地覆盖升级、数据目录与已有脚本：

1. **Workspace 与 npm 包名**：`@herdr-pocket/protocol`、`@herdr-pocket/relay`、`@herdr-pocket/hostd`、`@herdr-pocket/update` 等及 `--filter @herdr-pocket/...`。
2. **GitHub 仓库地址（`RELEASE_REPO`）**：主仓库切换为 `atmamis/atmamis`，同时在 TS / Rust / 安装脚本白名单与下载源回退中双兼容旧仓库 `Crosery/herdr-pocket`。
3. **移动端与桌面端应用 ID**：Android `applicationId`、iOS / macOS / Tauri `identifier` 与 HarmonyOS `bundleName`（`dev.crosery.herdrpocket*`）。
4. **底层工具与安装根**：底层终端工具 `herdr` / `hc` / `herdr-core`、CLI 兼容命令 `atma` / `hrp` / `herdr-pocket`、安装根目录 `~/.local/share/herdr-pocket`（Win `%LOCALAPPDATA%\Programs\herdr-pocket`）。
5. **线缆协议与本地控制面**：WebSocket / WebRTC 协议帧格式、本地控制 Socket / Windows Named Pipe 地址规则与深链兼容协议 `herdrpocket://`。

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
