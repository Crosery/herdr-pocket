<p align="center">
  <a href="https://crosery.github.io/herdr-pocket/">
    <img src="docs/readme/logo.png" alt="Atmamis Logo" width="96" height="96" />
  </a>
</p>

<h1 align="center">Atmamis</h1>

<p align="center">
  <strong>每台电脑上的 AI 编程 Agent，尽在一处从容掌控。</strong><br />
  通过 macOS、Windows、Linux、iOS、Android、HarmonyOS NEXT 与 Web，实时查看、接管并编排各台电脑上的 Claude Code、Codex、Gemini CLI、OpenCode、OMP 与原生终端。
</p>

<p align="center">
  <a href="https://github.com/Crosery/herdr-pocket/releases"><img alt="最新版本" src="https://img.shields.io/github/v/release/Crosery/herdr-pocket?style=flat-square&label=release&color=111215" /></a>
  <a href="https://github.com/Crosery/herdr-pocket/actions/workflows/ci.yml"><img alt="CI 构建状态" src="https://img.shields.io/github/actions/workflow/status/Crosery/herdr-pocket/ci.yml?branch=main&style=flat-square&label=ci" /></a>
  <a href="LICENSE"><img alt="开源协议 AGPL-3.0-only" src="https://img.shields.io/badge/license-AGPL--3.0--only-27272a?style=flat-square" /></a>
  <a href="#安装包下载"><img alt="支持平台" src="https://img.shields.io/badge/platforms-macOS%20%7C%20Windows%20%7C%20Linux%20%7C%20iOS%20%7C%20Android%20%7C%20HarmonyOS%20NEXT-3f3f46?style=flat-square" /></a>
</p>

<p align="center">
  <a href="README.md">English</a> &middot;
  <strong>简体中文</strong> &middot;
  <a href="https://crosery.github.io/herdr-pocket/">官方网站</a> &middot;
  <a href="#快速开始">快速开始</a> &middot;
  <a href="#安装包下载">安装包下载</a> &middot;
  <a href="docs/deploy/README.md">自托管文档</a>
</p>

<br />

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/readme/preview-dark.webp" />
    <source media="(prefers-color-scheme: light)" srcset="docs/readme/preview-light.webp" />
    <img alt="Atmamis 桌面分屏工作台与移动端多设备协同实景" src="docs/readme/preview-light.webp" width="100%" />
  </picture>
</p>

---

## 视觉一览

| 分屏工作台与空间文件夹 | 多空间 AI 浏览器 | 按需扩展与插件中心 |
| :---: | :---: | :---: |
| ![Atmamis 分屏工作台](apps/site/public/assets/showcase/desktop-light.webp) | ![Atmamis 多空间 AI 浏览器](apps/site/public/assets/showcase/browser-ai-light.webp) | ![Atmamis 按需插件中心](apps/site/public/assets/showcase/plugins-light.webp) |
| 对话、原生 `xterm` 终端、Diff、悬浮视窗与拖拽式空间文件夹同框协作。 | 按空间隔离网页与标签，虚拟光标实时可见，一键人工接管。 | 单窗扩展市场统一管理：AI 浏览器、OpenCU 与通知插件出厂默认关闭（`false`）。 |

| 全端协同控制面 | 多空间视窗与接管边界 | 墨线小羊与例行唤醒 |
| :---: | :---: | :---: |
| ![Atmamis 全端协同](apps/site/public/assets/showcase/ecosystem-hero.webp) | ![Atmamis AI 浏览器空间总览](apps/site/public/assets/showcase/ai-browser-portal.webp) | ![Atmamis 墨线小羊与按需插件](apps/site/public/assets/showcase/xiaoyang-plugins.webp) |
| 桌面端、iOS、Android 与鸿蒙同源同步，加密直连与自建中转无缝切换。 | 遇登录与二次验证自动暂停退让，操作控制权始终握在人手里。 | 云端模型 / 本地 Agent 双驱动，支持定时唤醒且零强制捆绑插件。 |

## 核心能力

| 多端全局指挥 | 分屏工作台与 Worktree | 透明 AI 浏览器与接管 |
| :---: | :---: | :---: |
| ![小羊多端协同指挥](apps/site/public/assets/showcase/xiaoyang-command.webp) | ![小羊分屏工作台](apps/site/public/assets/showcase/xiaoyang-workbench.webp) | ![小羊 AI 浏览器与虚拟光标](apps/site/public/assets/showcase/xiaoyang-browser.webp) |
| **跨电脑一屏掌握。** 聚合 Mac、Linux 与 Windows 上的 `运行中`、`需要你` 与 `已完成` 任务。 | **零套壳原生 CLI 编排。** 结构化对话、真终端分屏、空间文件夹与独立 Git Worktree 开箱即用。 | **每一步点击都清晰可见。** 空间级隔离 Profile、实时虚拟光标提示，随时接管或交还 AI。 |

| 日历定时与例行提醒 | 实时遥测与远程视窗 | 随身口袋移动控制 |
| :---: | :---: | :---: |
| ![小羊日历与定时唤醒](apps/site/public/assets/showcase/xiaoyang-calendar.webp) | ![小羊实时遥测与主机状态](apps/site/public/assets/showcase/xiaoyang-telemetry.webp) | ![小羊移动端随身操控](apps/site/public/assets/showcase/xiaoyang-mobile.webp) |
| **小羊替你盯进度。** 设定周期巡检与日程唤醒，跑完或卡住主动提醒，并汇总今日进展。 | **端口、额度与悬浮回传。** 实时掌握本机监听端口、模型额度、开销统计与低延迟加密直连视窗。 | **离开工位也能从容拍板。** 在 iOS、Android 与鸿蒙随时审批确认、看终端或发起实时语音指挥。 |

## 快速开始

三样东西、两分钟跑通：**你的中转服务器**、**每台电脑的守护进程**、**任意客户端**。

### 品牌升级说明（Herdr Pocket → Atmamis）

**Atmamis** 为原 **Herdr Pocket** 的全新品牌名，老用户可无感原地升级：`atma` 与 `hrp` / `herdr-pocket` 命令长期并存，`~/.config/herdr-pocket` 与 `~/.local/state/herdr-pocket` 配置目录及多端应用包名保持 100% 兼容（详见 [品牌过渡与 CLI 兼容指南](docs/migration/atmamis-cli-compatibility.md)）。

### 1. 部署自托管中转服务器

支持 Docker Compose、原生 Node + systemd、Fly.io、Render、Kubernetes 及免开端口的 Cloudflare Tunnel（详见 [部署文档](docs/deploy/README.md)）：

```sh
curl -fsSL https://raw.githubusercontent.com/Crosery/herdr-pocket/main/scripts/install-relay.sh | sudo bash -s -- --domain pocket.example.com
```

### 2. 在受控电脑接入 `hostd`

**macOS / Linux：**

```sh
curl -fsSL https://raw.githubusercontent.com/Crosery/herdr-pocket/main/scripts/install-host.sh | bash -s -- --server https://pocket.example.com
```

**Windows (PowerShell)：**

```powershell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/Crosery/herdr-pocket/main/scripts/install-host.ps1))) -Server https://pocket.example.com
```

> **中国大陆加速提示：** 在上述脚本地址前拼接 `https://ghfast.top/` 即可加速拉取；安装后运行 `herdr-pocket update --probe` 可自动测速并记住最快的镜像源。

### 3. 在桌面、手机或浏览器配对

从下方 [安装包下载](#安装包下载) 安装对应客户端，运行 `herdr-pocket pair` 扫码或打开一次性配对链接加入，或直接在任意浏览器访问 `https://<你的中转域名>/app/`。

## 安装包下载

全部多端产物均由 GitHub Actions 自动构建、公证签名并附带 `SHA256SUMS` 与中文更新日志，完整正式版与 `beta` 预发布版见 [GitHub Releases](https://github.com/Crosery/herdr-pocket/releases)。

| 平台 | 架构 / 格式 | 正式版直链 | 说明 |
| --- | --- | --- | --- |
| **macOS** | Apple Silicon (`arm64`) `.dmg` | [herdr-pocket-0.3.45-macos-arm64.dmg](https://github.com/Crosery/herdr-pocket/releases/download/v0.3.45/herdr-pocket-0.3.45-macos-arm64.dmg) | 公证签名 Tauri v2 原生桌面端 |
| **macOS** | Intel (`x64`) `.dmg` | [herdr-pocket-0.3.45-macos-x64.dmg](https://github.com/Crosery/herdr-pocket/releases/download/v0.3.45/herdr-pocket-0.3.45-macos-x64.dmg) | 公证签名 Intel Mac 桌面端 |
| **Windows** | `x64` NSIS 安装器 `.exe` | [herdr-pocket-0.3.45-windows-x64-setup.exe](https://github.com/Crosery/herdr-pocket/releases/download/v0.3.45/herdr-pocket-0.3.45-windows-x64-setup.exe) | 推荐的标准安装向导 |
| **Windows** | `x64` `.msi` 安装包 | [herdr-pocket-0.3.45-windows-x64.msi](https://github.com/Crosery/herdr-pocket/releases/download/v0.3.45/herdr-pocket-0.3.45-windows-x64.msi) | 静默 / 批量部署包 |
| **Linux** | `x64` `.AppImage` | [herdr-pocket-0.3.45-linux-x64.AppImage](https://github.com/Crosery/herdr-pocket/releases/download/v0.3.45/herdr-pocket-0.3.45-linux-x64.AppImage) | 免安装 X11 / Wayland 便携镜像 |
| **Linux** | `x64` Debian / Ubuntu `.deb` | [herdr-pocket-0.3.45-linux-x64.deb](https://github.com/Crosery/herdr-pocket/releases/download/v0.3.45/herdr-pocket-0.3.45-linux-x64.deb) | `apt` / `dpkg` 安装包 |
| **Android** | `arm64` `.apk` | [herdr-pocket-0.3.45-android-arm64.apk](https://github.com/Crosery/herdr-pocket/releases/download/v0.3.45/herdr-pocket-0.3.45-android-arm64.apk) | 原生 WebRTC 直连、应用内更新与语音通话 |
| **HarmonyOS NEXT** | `arm64` `.hap` | [herdr-pocket-0.3.45-harmonyos-arm64.hap](https://github.com/Crosery/herdr-pocket/releases/download/v0.3.45/herdr-pocket-0.3.45-harmonyos-arm64.hap) | Stage 模型 ArkTS 原生外壳 |
| **iOS** | `arm64` `.ipa` | [herdr-pocket-0.3.45-ios-arm64.ipa](https://github.com/Crosery/herdr-pocket/releases/download/v0.3.45/herdr-pocket-0.3.45-ios-arm64.ipa) | AltStore / SideStore / TrollStore 侧载 |
| **中转与守护进程** | 跨平台源码包 `.tar.gz` | [herdr-pocket-0.3.45.tar.gz](https://github.com/Crosery/herdr-pocket/releases/download/v0.3.45/herdr-pocket-0.3.45.tar.gz) | 供 `install-host` 与 `herdr-pocket update` 使用 |

## 系统架构与安全边界

```mermaid
flowchart LR
  Clients["多端客户端: macOS · Windows · Linux · iOS · Android · HarmonyOS NEXT · Web"]
  Relay["自建中转 Relay (WSS · 小羊助理 · 日历定时 · /app)"]
  Hostd["受控电脑 hostd (PTY · Uniflo · 受守卫更新 · 视窗 · 浏览器)"]
  Agents["CLI Agent: Claude Code · Codex · Gemini CLI · OpenCode · OMP · Shell"]

  Clients <-->|"TLS WebSocket 主动外连"| Relay
  Relay <-->|"TLS WebSocket 主动外连（电脑零开放端口）"| Hostd
  Clients <-.->|"加密直连通道（局域网 / Tailscale / 原生 WebRTC）"| Hostd
  Hostd <--> Agents
```

### 仓库模块划分

| 目录 | 职责说明 |
| --- | --- |
| `packages/protocol` | 跨端版本化设备、Agent、对话流、RPC、直连分包与工作区日历同步线协议。 |
| `packages/update` | 发布清单校验、镜像测速与受守卫更新基础能力。 |
| `apps/relay` | Node.js + SQLite 中转服务：`SHA-256` 哈希凭证存储、AES-256-GCM `<db>.key` 密钥密封、小羊助理与日历定时调度引擎、托管 `/app/` H5 客户端。 |
| `apps/hostd` | 受控电脑守护进程：桥接 `hc` PTY、`Uniflo` 记录、Git Worktree、受守卫自更新与看门狗回滚、终端浮窗流及按需浏览器 / OpenCU 运行时。 |
| `apps/desktop` | React 19 + Tauri v2 跨平台桌面工作台（macOS / Windows / Linux）与鸿蒙共享前端包。 |
| `apps/mobile` | Expo SDK 58 移动端（Android & iOS），内置原生 `PocketRtc` 加密直连传输模块。 |
| `apps/harmony` | HarmonyOS NEXT Stage 模型 ArkTS 原生壳。 |
| `apps/site` | 官方产品着陆页（Vite + Three.js + GSAP）。 |
| `tests/` | 跨包契约、仓级门禁、大规模压测仿真、E2E 韧性与永久回归用例账本（`tests/bugs/`）。 |

### 信任与安全边界

- **完全自主掌控的中转模型**：客户端与电脑通信全程 TLS 传输加密（局域网与 WebRTC 直连路径采用 ChaCha20-Poly1305 / DTLS）；中转路径在服务端内存中交换消息，不面向运维方做盲盒端到端密文，因此优先提供两分钟一键自托管，把全部数据与密钥留在你自己的基础设施上。
- **可吊销身份与落盘加密**：设备令牌仅存 `SHA-256` 哈希；配对邀请一次性有效且 10 分钟过期；模型密钥、搜索密钥与 Webhook 密钥均经 AES-256-GCM 密封落盘并在接口回读中脱敏。
- **出厂默认零启用**：AI 浏览器、OpenCU（`computer-use`）、`webfetch` 与 Webhook 插件默认全部关闭（`false`）；外发网页请求强制校验 DNS 与目标 IP 阻断私网/回环 SSRF；人工接管即时中止所有自动化操作。

<details>
<summary>按需浏览器操控 CLI（<code>herdr-pocket browser</code>）与跨电脑命令编排</summary>

开启 `plugins.aiBrowser` 后，Agent 或自动化脚本可通过标准 CLI 驱动 Space 浏览器：

```sh
herdr-pocket browser status --json
herdr-pocket browser open http://localhost:3000 --space work --page app
herdr-pocket browser snapshot --space work --json
herdr-pocket browser click @e12 --space work --label "提交登录"
herdr-pocket browser fill @e14 "hello" --space work
herdr-pocket browser handoff --space work --reason "需要人工完成短信验证"
herdr-pocket browser resume --space work
```

在任意已配对电脑的终端中查看、指挥其他电脑上的 Agent（支持 `--read-only` 与 `--allow` 权限收敛）：

```sh
herdr-pocket agents
herdr-pocket read macbook/t42
herdr-pocket send macbook/t42 "跑一下回归测试"
herdr-pocket logs --level warn --follow
```

</details>

## 本地开发与验证

```sh
pnpm install
pnpm verify:fast        # L1+L2 全仓、桌面端、移动端与 Rust 快速校验
pnpm verify:pr          # 完整 PR 门禁：跨包契约、仓级护栏、测试只读守卫与卫生检查
```

按模块单独验证：

```sh
pnpm typecheck
pnpm --filter @herdr-pocket/relay test
pnpm --filter @herdr-pocket/hostd test
pnpm --dir apps/desktop typecheck && pnpm --dir apps/desktop test
pnpm --dir apps/mobile typecheck
```

工程约定、验证分层、UI 原语红线与发布流程见 [AGENTS.md](AGENTS.md)、[docs/README.md](docs/README.md)、[docs/testing-and-verification.md](docs/testing-and-verification.md) 及 [docs/design/ui-component-rules.md](docs/design/ui-component-rules.md)。

## 第三方开源致谢

- 可选的 **跨端桌面操控（`computer-use`）** 插件底层驱动来自 **[Daily-AC/opencu](https://github.com/Daily-AC/opencu)**（MIT 协议，Copyright © 2026 OpenCU contributors），以独立外部运行时按需安装，完整声明见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。

## 许可证

Copyright © 2026 Crosery

Atmamis（原 Herdr Pocket）以 [GNU Affero General Public License v3.0 only](LICENSE)（AGPL-3.0-only）发布：

- 可以自由使用、学习、修改和再分发，包括商用。
- 分发修改版（安装包、镜像、压缩包），必须以同样的协议附上完整源码。
- 只把修改过的中转服务或 App 部署出去让别人通过网络使用、不分发程序，也必须向这些用户公开修改后的源码。这一条是 AGPL 比 GPL 更严格的地方。
- 不能把它或它的一部分并进闭源产品。
- 本协议不授予 “Atmamis” 与 “Herdr Pocket” 名称和 Logo 的商标使用权。发布修改版请换一个名字和包名，不要让人误以为是官方版本。

**Additional permission under AGPL-3.0 section 7.** The website in `apps/site` may be combined with GSAP (distributed under its own “Standard no-charge” license), and the intro video project in `apps/site/video` with Remotion (distributed under the Remotion License), without those libraries falling under the AGPL. They keep their own terms: Remotion, for example, requires a paid company license above a certain team size. Neither library is used by the relay, the computer daemon or the mobile and desktop client apps.
