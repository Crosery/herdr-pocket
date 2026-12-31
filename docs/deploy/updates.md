# 更新与发布

## 版本号

整个项目只有一个版本号：根目录 `package.json` 的 `version`。中转服务（`/v1/health` 里的 `version`）和电脑端（`atma version`）都从这里读。发布时 `scripts/set-version.mjs` 把它同步到各个包和 Android App 的 `app.json`（`version`）；App 的构建插件再由它算出 `versionCode = 主版本×1000000 + 次版本×1000 + 修订号`（例如 1.2.3 → 1002003），保证每次更新的 versionCode 都更大。

## 一次发布里有什么

打 `vX.Y.Z` 标签后，`.github/workflows/release.yml` 生成标题为 `Atmamis X.Y.Z` 的 GitHub Release：

| 文件 | 用途 |
|---|---|
| `atmamis-X.Y.Z.tar.gz` | 中转服务 + 电脑端的发布包，已带生产依赖，不分系统和 CPU。安装脚本和 `update` 用它 |
| `atmamis-X.Y.Z-android-arm64.apk` | Android App。App 内更新用它 |
| `atmamis-X.Y.Z-ios-unsigned.ipa` | iOS 未签名安装包（侧载使用） |
| `atmamis-X.Y.Z-harmony-unsigned.hap` | HarmonyOS NEXT 未签名安装包 |
| `atmamis-X.Y.Z-macos-{arm64,x64}.dmg` | macOS 桌面端安装包（Apple Silicon / Intel） |
| `atmamis-X.Y.Z-windows-x64-{setup.exe,.msi}` | Windows 桌面端安装包 |
| `atmamis-X.Y.Z-linux-x86_64.{AppImage,deb}` | Linux 桌面端安装包 |
| `RELEASE-NOTES.md` | 该版本的中文详细更新公告，桌面端镜像线路可直接拉取展示 |
| `SHA256SUMS` | 上述发布文件的 SHA256，安装脚本、桌面端和 `update` 下载后都会核对 |

同时推送镜像 `ghcr.io/<owner>/atmamis-relay:X.Y.Z`、`:X.Y` 和 `:latest`（amd64 + arm64）。带 `-rc.1` 这类后缀的标签发布为预发布，不打 `latest`，也不会被 `update` 选中。更新器同时兼容新旧发布文件名（`atmamis-*` / `herdr-pocket-*`）。

## 各部分怎么更新

| 部分 | 命令 | 做了什么 |
|---|---|---|
| 电脑端 | `atma update` | 查 GitHub 最新 Release → 下载发布包并核对 SHA256 → 解压到 `releases/<版本>` → 试启动一次 → 切换 `current` → 重启 launchd / systemd 服务。`--rollback` 退回上一个版本 |
| 中转服务（Node + systemd） | `sudo herdr-pocket-relay update` | 同上，重启 `atmamis-relay.service` |
| 中转服务（Docker） | `sudo herdr-pocket-relay update` | `docker compose pull && docker compose up -d`，数据卷保留 |
| Fly.io / 其他平台 | 重新部署 | 重新拉 `latest` 镜像 |
| 手机 App | App 内提示 | 下载 APK 安装 |

说明：

- `update` 只会重启属于这份安装的服务（服务文件里写着这个安装目录）；别的方式装的不会碰，只提示你自己重启。
- 只保留当前和上一个版本，更早的自动删掉。
- 发布包缺失时（比如手动建的 Release），`update` 退回到 GitHub 的源码包，这时需要本机有 pnpm。
- 想从自己的 fork 更新：`ATMAMIS_REPO=<owner>/<repo> atma update`（旧变量 `HERDR_POCKET_REPO` 同样兼容）；安装脚本同样认这个变量。
- 查询 GitHub 有频率限制（未登录每小时 60 次），设置 `GITHUB_TOKEN` 可以放宽。

电脑端还会查它依赖的 hc（herdr-core）、Herdr 桌面版和 uniflo 有没有新版本：启动后几分钟查一次，之后大约每天一次，只报告，不安装。hc 看 Herdr 发布服务器的 `core/latest.json`（设了 `HERDR_RELEASES_URL` 就用它），只有和正在运行的 hc 同一代（`generation`）的版本才算可更新；Herdr 桌面版装了才查 `app/latest.json`；uniflo 用它自己的 `uniflo update --check --json`。离线时保留上次的结果。每次的结果写进日志（`atma logs --kind update`），`atma status` 的 `upstream` 一行能看到。`update.checkTools: false` 可以关掉，详见[配置说明](../config.md#updates-of-hc-the-herdr-app-and-uniflo)。

### 中国大陆

在中国大陆直连 GitHub 很慢或者连不上（2026-11 实测：直连下载 APK 约 100 KB/s，`atma update` 直连失败），所以先判断设备在哪个地区，再决定先找哪些下载源：

- 地区按这个顺序定：先看 `ATMAMIS_MIRROR`（兼容旧变量 `HERDR_POCKET_MIRROR`，`1` 或 `cn` 先走镜像，`0` 或 `global` 先走 GitHub）；没设就看 `config.json` 里的 `update.region`（`cn`、`global`，`auto` 等于没写，见[配置说明](../config.md#computers-and-the-desktop-app-configjson)）；再没有就看时区，时区是中国大陆的（`Asia/Shanghai` 等；Windows 是“China Standard Time”）算中国大陆。电脑端、中转服务和安装脚本都按这个顺序。
- 下载源的顺序：`update.mirrors` 里自己配的镜像排最前；中国大陆接着是 `ghfast.top`、`gh-proxy.com`、`cdn.gh-proxy.com`、`edgeone.gh-proxy.com`，最后才是 GitHub；其他地区 GitHub 在前，镜像在后。
- 不是一个一个地试：查新版本时同时向所有源要最新 Release 的 `SHA256SUMS`，每个最多等 4 秒，第一个回答后其他的再等 150 ms，然后选最快的；两个源差不到 150 ms 时，排在前面的优先。选中的源记一天（`~/.local/state/atmamis/sources.json`，Windows 在 `%LOCALAPPDATA%\atmamis\sources.json`；若旧 `~/.local/state/herdr-pocket` / `%LOCALAPPDATA%\herdr-pocket` 已存在则继续沿用，不迁移），这一天里查新版本和下载都先找它，下载失败再按上面的顺序换下一个。所有源都没在时限内回答时，才一个一个慢慢试，GitHub API 也在其中（中国大陆放最后，其他地区放最前）。
- `atma update --check` 会说地区是怎么定的、哪个源回答的、用了多久；`atma update --probe` 当场把所有源测一遍，打印每个的用时，并记下最快的。
- 电脑端自动查新版本：启动后 1 到 5 分钟查第一次，之后每隔 `update.checkIntervalHours`（默认 24 小时，前后随机差 10%，免得很多电脑同时查）。每次查的结果、来源和用时都写进日志（`atma logs --kind update`）。设 `ATMAMIS_UPDATE_CHECK=0`（兼容 `HERDR_POCKET_UPDATE_CHECK=0`）或 `update.autoCheck: false` 就不自动查。
- 安装脚本（`install-host.sh`、`install-host.ps1`）下载前也会这样测一遍，但只用内置的镜像，不读 `update.mirrors`。
- 版本信息读的是最新 Release 的 `SHA256SUMS`。镜像能转发这个文件，但转发不了 GitHub API。
- 安装脚本要下载 Node 时，校验值总是取自 nodejs.org，Node 安装包本身在中国大陆先从 `npmmirror.com` 下载。
- 不管从哪里下载，都会核对 `SHA256SUMS`。手机端 Android 还会检查签名，只接受同一把密钥签名的更新包。
- 服务器时区常常是 UTC：设 `ATMAMIS_MIRROR=1` 强制先走镜像，设成 `0` 则先走 GitHub；也可以在 `config.json` 里写 `update.region`。
- 手机 App 只看手机的时区，也不测速。这套逻辑从 0.1.4 起才有，0.1.3 及以前的 App 还是直连 GitHub。

## 发布步骤（强制包含更新公告）

每次发版打 tag 时，**必须**随版本提交一份详细的中文更新公告并用它生成附注标签（annotated tag），确保 GitHub Release 页面和客户端应用内更新弹窗都能展示完整说明：

1. 编写详细公告文件 `docs/releases/vX.Y.Z.md`，建议包含：
   - `# Atmamis vX.Y.Z 更新公告`
   - `## 更新亮点`
   - `## 新增功能`
   - `## 交互与体验优化`
   - `## 问题修复`
   - `## 多端与升级说明`
   > 公告内容面向用户，禁止写入私有域名、IP、本机路径、签名 ID 或敏感凭据。
2. 同步版本号并提交公告与代码：

```sh
node scripts/set-version.mjs X.Y.Z
git add -A && git commit -m "release: vX.Y.Z"
git tag -a vX.Y.Z -F docs/releases/vX.Y.Z.md
git push origin main vX.Y.Z
```

3. 工作流 `.github/workflows/release.yml` 会读取 `docs/releases/vX.Y.Z.md`（若缺失则回退读取 `vX.Y.Z` 附注标签正文；若两者均为空或过短则直接失败阻断发布），生成 `dist/RELEASE-NOTES.md` 写入 `SHA256SUMS`，并将完整公告置顶写入 GitHub Release 说明（即使该标签对应的 Release 已提前创建，也会通过 `gh release edit` 同步更新说明）。
4. 若本地额外构建并上传公证后的 macOS DMG，需一并更新该版本的 `SHA256SUMS`（覆盖含 `RELEASE-NOTES.md` 在内的全部资产），并用 `gh release view vX.Y.Z` 核对 Release 顶部公告与全部资产是否完整无误。
5. 已经存在的标签可在 Actions 里手动运行 Release 重新构建（`workflow_dispatch`，填标签），产物和公告都会同步刷新。

## 一键自动发版（Auto Release）

除了本地手工执行 `set-version.mjs` 与打附注标签外，仓库还提供 `.github/workflows/auto-release.yml`（Actions → **Auto Release** → Run workflow），在 `main` 上一键完成：

1. 自动跑完发版前置检查（`relay` / `hostd` / `update` 类型检查与单测、`shellcheck`、`apps/mobile` 类型检查）；
2. 通过 `scripts/prepare-release.mjs` 计算下一版本号（`patch` / `minor` / `major` / `custom`）；若 `docs/releases/vX.Y.Z.md` 尚未提前写好，则按上一版本以来的提交自动生成包含五段固定标题的中文公告（已手工写好则原样保留）；
3. 执行 `scripts/set-version.mjs` 同步全仓库版本号，提交并推送附注标签 `vX.Y.Z`；
4. 直接通过 `workflow_call` 串联 `.github/workflows/release.yml` 完成全平台构建、GitHub Release 发布与 iOS TestFlight 上传（支持勾选 `dry_run` 先预览不推代码不打 tag）。

## iOS 签名与自动 TestFlight

GitHub Release 仍继续发布面向侧载用户的未签名 `.ipa`；配置好以下独立的 `IOS_*` Secrets（与 macOS 公证用的 `APPLE_*` Secrets 完全隔离）后，支持按需一键签名并上传 TestFlight：

- **默认防刷护栏（显式开启才推 TestFlight）**：日常 `git push origin vX.Y.Z` 触发 `release.yml` 时**默认不自动上传 TestFlight**，避免高频迭代连续推包触发 Apple `ITMS-90382` 冷却限流；仅在手动运行 **TestFlight** 工作流，或在 **Auto Release / Release** 中显式勾选 `upload_testflight = true` 时执行 `scripts/ios-sign-and-upload.sh` 签名并上传。
- **快速补传 / 验签**：可随时手动运行 Actions → **TestFlight**（`.github/workflows/testflight.yml`），默认 `resign-release-ipa` 模式直接下载已有 Release 的未签名 `.ipa` 重签上传（约 1 分钟，无需重编 Xcode），并支持 `dry_run` 先验证证书与描述文件匹配度。
- **零人工点击分发**：`apps/mobile/app.json` 已声明 `ITSAppUsesNonExemptEncryption: false`，配合 App Store Connect 内部测试组开启「自动分发」，新包处理完成后自动推送到内测设备，无需每次到后台手动填写出口合规。

### CI 用的 iOS Secrets

在 GitHub 仓库 Settings → Secrets and variables → Actions 中配置：

| Secret | 必填 | 说明 |
|---|---|---|
| `IOS_DISTRIBUTION_P12_BASE64` | 是 | `Apple Distribution` 证书 `.p12` 的 base64（macOS `base64 -i cert.p12 \| tr -d '\n'`） |
| `IOS_DISTRIBUTION_P12_PASSWORD` | 是 | `.p12` 导出密码 |
| `IOS_PROVISIONING_PROFILE_BASE64` | 是 | 绑定对应 Bundle ID 与上述证书的 App Store `.mobileprovision` 的 base64（需含 `beta-reports-active=true`） |
| `IOS_ASC_API_KEY` | 是 | App Store Connect API `.p8` 私钥内容（原文 PEM 或 base64 均可） |
| `IOS_ASC_KEY_ID` | 是 | App Store Connect API Key ID |
| `IOS_ASC_ISSUER_ID` | 是 | App Store Connect Issuer ID（UUID） |
| `IOS_ASC_KEY_SUBJECT` | 推荐 | 若使用按单 App 隔离的 **Individual API Key**（`ApiKey_<KEY_ID>.p8`），填 `user`；若使用 Team API Key，留空 |
| `IOS_APP_APPLE_ID` | 可选 | App Store Connect 中该 App 的数字 Apple ID；填写后走 `xcrun altool --upload-package` 并支持等待处理状态 |

### Apple 风控与限流护栏

- **绝不**在每次 `main` 提交或普通 `push tag` 上自动推包；仅在显式运行 `TestFlight` 工作流或 `Auto Release / Release` 手动勾选 `upload_testflight` 时上传，从机制上避开高频刷包限流（`ITMS-90382` / HTTP 429）。
- 仅使用固定预签 `.p12` + `.mobileprovision` 手动重签，CI 绝不调用 `-allowProvisioningUpdates` 自动创建证书。
- 仅面向内部测试组（Internal Testing，免 Beta 审核、上限 100 人）自用与团队联调，不对外公开分发，不触碰 Apple 开发者协议红线。

## Android 签名

本地构建和 CI 用同一把密钥、同一种方式签名：Gradle 的 `-Pandroid.injected.signing.*` 参数。密钥只生成一次，放在仓库外面。

### 1. 生成自己的密钥（fork 也一样）

```sh
keytool -genkeypair -v -keystore /path/to/atmamis-release.jks \
  -alias atmamis -keyalg RSA -keysize 4096 -validity 10000
```

`keytool` 会交互地问密码，密码不会留在 shell 历史里。把 keystore 文件放在仓库以外的位置，密码存进系统钥匙串或密码管理器。默认的 PKCS12 格式里密钥密码和 keystore 密码是同一个。

### 2. 本地签名构建

```sh
cd apps/mobile
pnpm install --ignore-workspace
pnpm exec expo prebuild --platform android --no-install   # android/ 不进仓库，第一次和改了 app.json 后要跑
cd android
./gradlew assembleRelease -PreactNativeArchitectures=arm64-v8a -Pexpo.webp.animated=true \
  -Pandroid.injected.signing.store.file=/path/to/atmamis-release.jks \
  -Pandroid.injected.signing.store.password="$ANDROID_KEYSTORE_PASSWORD" \
  -Pandroid.injected.signing.key.alias=atmamis \
  -Pandroid.injected.signing.key.password="$ANDROID_KEYSTORE_PASSWORD"
```

密码从环境变量取，不要直接写在命令里。macOS 上可以先从钥匙串读出来，例如 `export ANDROID_KEYSTORE_PASSWORD=$(security find-generic-password -s <钥匙串条目名> -w)`。产物在 `app/build/outputs/apk/release/app-release.apk`。不带这四个参数时，APK 用 debug 密钥签名。

核对签名：`apksigner verify --print-certs app-release.apk`。本地包和 CI 包的 `SHA-256` 指纹应该一样。

### 3. CI 用的四个 Secret

在 GitHub 仓库 Settings → Secrets and variables → Actions 里加：

| Secret | 内容 |
|---|---|
| `ANDROID_KEYSTORE_BASE64` | keystore 文件的 base64：macOS `base64 -i /path/to/atmamis-release.jks`，Linux `base64 -w0 /path/to/atmamis-release.jks` |
| `ANDROID_KEYSTORE_PASSWORD` | keystore 密码 |
| `ANDROID_KEY_ALIAS` | 密钥别名（上面例子里是 `atmamis`） |
| `ANDROID_KEY_PASSWORD` | 密钥密码；和 keystore 密码相同可不填 |

`release.yml` 把 keystore 解码到 runner 的临时目录，再用上面同样的 `-Pandroid.injected.signing.*` 参数构建。每次构建的签名证书指纹会写在工作流的 Summary 里。

没配这些 Secret 时，APK 用公开的 debug 密钥签名，工作流会给出警告。这样的包可以拿来测试，但任何人都能用同一个密钥签出“更新”，不要发给用户。

### 密钥丢了就不能原地更新

Android 只接受和已装 App 签名相同的更新。keystore 文件或密码一旦丢失，所有已经装上的 App 都没法再覆盖更新（包括 App 内更新），只能卸载重装，卸载后要重新配对。所以 keystore 和密码至少要另外备份一份，也放在仓库以外。

同理，换签名就要卸载重装：从 debug 签名的测试包换到正式签名的包，需要卸载重装一次。fork 如果没改包名，用自己的密钥签出的 APK 不能覆盖安装官方签名的 App，反过来也不行。

## Linux 桌面端应用内更新与自定义启动器

Linux 桌面端点击「立即重启并更新」后，应用会释放独立后台更新脚本 `~/.local/state/atmamis/updates/apply-update-linux.sh`（若旧状态目录 `~/.local/state/herdr-pocket` 已存在则沿用旧目录），并记录以下诊断文件：

- `~/.local/state/atmamis/updates/apply-update-linux.log`：按 UTC 时间记录锁获取、旧进程退出等待、原子替换、权限校验与探活结果。
- `~/.local/state/atmamis/updates/last-launch.log`：保留最近一次重启子进程的 stdout/stderr（单槽覆盖，不会无限累积），用于排查探活窗口之后才出现的 WebKitGTK / GStreamer 错误。

若通过自定义包装脚本或 `.desktop` 入口启动（例如将 AppImage 解包到宿主系统 `libwebkit2gtk-4.1` 环境运行），可通过以下任一方式让应用内更新始终回调同一启动器（脚本会校验目标必须是普通可执行文件，绝不经 `eval` 或 `sh -c` 执行）：

1. 环境变量：`export ATMAMIS_DESKTOP_LAUNCHER=/path/to/your-launcher.sh`（兼容旧变量 `HERDR_POCKET_DESKTOP_LAUNCHER`，更新脚本重启新进程时会自动继续透传该变量）。
2. 持久化配置文件：将可执行启动器路径写入 `~/.config/atmamis/desktop-launcher`（首次启动自动复制迁移旧 `~/.config/herdr-pocket` 目录；首行非注释路径，也可用 `ATMAMIS_LAUNCHER_FILE` / `HERDR_POCKET_LAUNCHER_FILE` 覆盖路径）。

若 AppImage 下遇到 GTK 主题被默认覆盖为 `Adwaita:light`，可通过 `ATMAMIS_GTK_THEME`（兼容 `HERDR_POCKET_GTK_THEME`）或 `APPIMAGE_GTK_THEME` 覆盖。

### Linux WebKit2GTK 内存与渲染环境变量建议

Atmamis 在 Linux 下启动 GTK / WebKit2GTK 之前，若用户未显式覆盖，会默认设置 `MALLOC_MMAP_THRESHOLD_=1048576`（1 MiB）：

- 让 64 KiB–1 MiB 的 WebKit2GTK Cairo 帧与瓦片缓冲在 glibc 热堆中复用，避免 `65536`（64 KiB）引发每秒 13–14 万次 minor page faults 与单核 CPU 满载发热。
- 同时继续让数 MB 级大块临时缓冲通过 `munmap` 及时归还操作系统，防止长跑后 `[heap]` 膨胀至 ~2 GB。
- 如需手动控制阈值，显式设置 `MALLOC_MMAP_THRESHOLD_` 会被完整保留；设置 `ATMAMIS_DISABLE_LINUX_MALLOC_TUNE=1`（兼容旧变量 `HERDR_POCKET_DISABLE_LINUX_MALLOC_TUNE=1`）可完全跳过默认调整。

若之前为排查旧版本内存或渲染问题在启动脚本中配置过以下遗留激进变量，请尽快移除（应用会在启动日志与「设置 → 资源」诊断中自动提示）：

- `WEBKIT_DISABLE_COMPOSITING_MODE=1`（强制关闭硬件合成加速，导致全量 CPU 软件光栅化与发热）
- `MALLOC_TRIM_THRESHOLD_` 过低（`<= 131072`）
- `LD_PRELOAD` 包含 `autotrim` 强制裁剪库
- `MALLOC_MMAP_THRESHOLD_` 过低（`<= 65536`）

NVIDIA + X11 环境下若遇到 DMABUF 渲染异常或黑屏，请优先使用 `WEBKIT_DISABLE_DMABUF_RENDERER=1`（仅关闭 DMABUF 渲染路径并保留硬件合成加速），不要使用 `WEBKIT_DISABLE_COMPOSITING_MODE=1`。

## CI

`.github/workflows/ci.yml` 在推送到 main 和每个 PR 上运行：安装依赖、类型检查、relay / hostd / update 测试、shellcheck 检查安装脚本、打一次发布包、Android App 类型检查、构建一次中转服务镜像（不推送）。
