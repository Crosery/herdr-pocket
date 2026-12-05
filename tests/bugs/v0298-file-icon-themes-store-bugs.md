# v0.2.98 — VS Code 风格文件图标与可下载安装的文件图标主题

## 问题与需求背景

1. **文件列表缺乏语义图标**：右侧文件树、已打开文件标签页、Git 变更列表与目录预览中，`.py`、`.js`、`.mjs`、`.html`、`.md` 以及 `src` / `assets` / `data` / `renders` / `scripts` 等目录均共用同一套灰色通用 `<File />` / `<FileText />` / `<Folder />` 轮廓图标，难以像 VS Code 那样一眼区分文件类型与目录用途。
2. **文件图标主题体系缺失与不可下载安装**：需要将文件图标抽象为与配色主题同级的 `FileIconThemePackV1`（`kind: "icon-theme"`）扩展体系，内置 Material / Seti / Catppuccin / 极简线框 4 套离线图标主题，并接入统一扩展市场（`extensions.json#iconThemes` + 国内 CDN/代理镜像竞速 + SHA-256 校验 + 本地 JSON 导入导出 + 一键下载安装与实时切换）。

## 回归与抗压验证覆盖

- **VS Code 优先级匹配**：精确文件名、常见前缀（`.env.*` / `Dockerfile.*` / `tsconfig.*.json`）、多段复合扩展名（`.d.ts` / `.test.tsx` / `.tar.gz`）、单扩展名、语义目录展开/折叠与原型污染危险文件名（`__proto__` / `constructor` / `toString`）。
- **下载包 XSS 与畸形输入防线**：2,000+ 次随机对抗变异、恶意 SVG/脚本注入、`foreignObject`、路径遍历、循环继承、超限载荷与 SHA-256 篡改拦截。
- **扩展市场全链路**：镜像竞速容灾（首个脏镜像 SHA-256 不匹配自动切换干净镜像）、安装激活、重启持久化、版本升级检测、卸载回退、`custom` 安全矢量图元导入导出与 20,000 次高频树解析性能基准。
- **桌面视图接线与安全守卫**：校验 `WorkbenchView` / `ShellWork` / `GitPanel` / `PortalViewerModal` / `ThemeStorePanel` / `PluginsPane` / `FramePanes` / `SettingsFrame` 接线与零 `dangerouslySetInnerHTML`。
