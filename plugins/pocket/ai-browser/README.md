# AI 浏览器（CEF 158 原生引擎插件）

独立维护的跨平台 **Chromium Embedded Framework (CEF 158)** 浏览器插件目录。主客户端（Tauri v2，~11 MB）保持零静态依赖；用户从「扩展市场」安装本插件后，按需下载并拉起独立多进程 CEF 引擎，在主标签页内提供像素级 Retina 无压缩原生渲染、独立窗口弹出、完整 CDP 调试与网络抓包。

## 目录结构

```text
plugins/pocket/ai-browser/
├── manifest.json             # 插件元数据（同步 plugins/registry.ts）
├── index.ts                  # TypeScript 插件导出
├── protocol.ts               # 桌面端 / hostd / CEF 引擎共享 IPC 与 SHM 表面协议
├── README.md                 # 本说明
└── cef/                      # 独立 Rust + CEF 158 工作区（不进入桌面端主 Cargo 构建）
    ├── Cargo.toml
    ├── engine/
    │   ├── Cargo.toml        # cef 158 (Apache-2.0/MIT)
    │   └── src/
    │       ├── main.rs       # CEF 多进程入口、CDP 端口与消息循环
    │       ├── engine.rs     # 多标签 OSR 渲染、独立原生窗弹出、键鼠/IME、Cookie 注入
    │       ├── shm.rs        # 无锁双缓冲 BGRA 共享内存表面 + PNG 快照
    │       ├── ipc.rs        # 127.0.0.1 Bearer 鉴权控制面 + cef-bridge.json (0600)
    │       ├── mac.rs        # macOS CefAppProtocol + Accessory/Regular 激活切换
    │       └── bin/herdr-pocket-cef-helper.rs  # macOS 子进程 Helper
    └── scripts/
        └── package-cef.sh    # 打包独立可下载的 CEF 插件包与 SHA256SUMS
```

## 架构特点

1. **零浏览器扩展，真实 Chromium 158 内核**：完整 Blink/V8、WebGL/媒体、原生 DevTools 与完整 CDP（`remote-debugging-port` 仅绑定 `127.0.0.1`），支持通过桌面端既有 Cookie 解密器按域名注入本机登录态。
2. **告别 JPEG 截图流与 1/4 缩角**：本地桌面标签页通过双缓冲无压缩 BGRA 共享内存表面直接交给 Tauri 原生视图合成（支持完整 Retina 2×/3× DPR），同时保留按需独立 Chromium 窗口弹出与手机端远程画面流。
3. **进程隔离与零主包膨胀**：CEF 运行在独立插件进程（`~/.local/share/herdr-pocket/plugins/cef-browser/`），崩溃不影响 Herdr Pocket 主界面，卸载后即可释放磁盘空间。
4. **页面交互走原生控件**：内嵌标签页的右键菜单（中文菜单项，另加「复制链接地址 / 复制图片地址 / 检查」）、文件选择框、鼠标指针形状、输入法候选框位置都由桌面端用 macOS 原生控件呈现；`alert / confirm / prompt` 与离开页面确认显示为应用内对话框。引擎在 SHM 头部 `44..48` 写 `ui_seq`、`48..52` 写指针类型，桌面端发现 `ui_seq` 变化后读 `GET /v1/tabs/{id}/ui`，用 `POST /v1/tabs/{id}/ui/resolve` 回答；看不到的提示 10 秒后自动取消，页面不会一直卡住。
5. **弹窗与下载**：`window.open` 打开的弹窗（如第三方登录）作为独立原生窗口运行，保留 `window.opener`，标签列表里带 `openerTabId`；普通 `_blank` 链接仍在当前标签打开。下载直接存到「下载」文件夹（可用 `--download-dir` 改），重名自动加序号，工具栏显示进度，点击即在访达中显示。`POST /v1/tabs/{id}/devtools` 在独立窗口打开 DevTools。

## 本地构建与打包

```sh
cd plugins/pocket/ai-browser/cef
# 可选：预装共享 CEF 158 二进制，加速增量编译
# export CEF_PATH="$HOME/.local/share/cef"
./scripts/package-cef.sh
```

## CLI

- `herdr-pocket browser run`：执行多步操作流脚本
- `herdr-pocket browser open | snapshot | click | fill | press`：单步页面操作
- `herdr-pocket browser net list | body | wait | clear`：HTTP 请求与响应体抓包
- `herdr-pocket browser doctor`：检查 CEF / Chromium 引擎状态
