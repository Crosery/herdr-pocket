# Official Server Launch Checklist

> 本清单仅包含通用占位符（如 `official.atmamis.example`、`cdn.official.atmamis.example`），不含任何真实域名、IP 地址、SSH 私钥或 OAuth/OSS 凭据。真实生产部署与凭据注入必须获得维护者显式授权后再执行。

## 一、上线前需由负责人提供的外部资源与决策

| 编号 | 资源 / 决策项 | 是否必需 | 说明与规格要求 |
| --- | --- | --- | --- |
| 1 | **官方服务域名 + DNS + TLS 证书** | 必需 | 例如 `https://official.atmamis.example`（需指向目标机公网 IP；若使用中国大陆节点须提前完成 ICP 备案，香港/海外节点免备案）。同时确认是否开放内置 STUN UDP 3478（例如 `stun:official.atmamis.example:3478`）。 |
| 2 | **目标服务器访问权限与生产部署授权** | 必需 | 推荐最低规格 4 vCPU / 4 GiB RAM / 20 Mbps 带宽；需要维护者显式授权部署操作及有效 SSH 访问方式（公钥授权或运维通道），并确认宿主机 80/443 是否已有 Nginx 承载其他站点（已有 Nginx 时必须使用反代共存方案，严禁再启 Caddy 抢占 80/443）。 |
| 3 | **GitHub / Google OAuth 2.0 App 凭据** | 必需（至少启用其一） | 需提供 `RELAY_OAUTH_GITHUB_CLIENT_ID` / `SECRET` 与（或）`RELAY_OAUTH_GOOGLE_CLIENT_ID` / `SECRET`。在 GitHub / Google 控制台登记的回调地址必须严格匹配：`https://<official-domain>/v1/auth/oauth/github/callback` 与 `https://<official-domain>/v1/auth/oauth/google/callback`。 |
| 4 | **对象存储（OSS）与 CDN 分流凭据（公私桶分离）** | 可选（首日可先关） | 若开启 E2EE 密文大文件分流，需提供私有桶的 AccessKey / SecretKey / Bucket / 存储区上传端点 / 私有签名 CDN 域名（`RELAY_OSS_PRIVATE_CDN_ORIGIN`）。**禁止**与公开安装包混用同一桶；公开安装包 302 分流（`RELAY_OSS_RELEASE_PUBLIC_BASE_URL` + `RELAY_OSS_RELEASE_REDIRECT_ENABLED=1`）须在发布流水线同步校验通过后再单独开启。 |
| 5 | **云端模型与语音转写策略及限额** | 决策项 | 明确官方服务器是否对普通 OAuth 用户开放服务端托管的文本大模型、实时语音或听写接口（`POCKET_ASSISTANT_*` / `POCKET_VOICE_*` / `POCKET_TRANSCRIBE_*`），以及计费方式、单租户并发/每日配额与默认是否关闭（建议首期仅开启零知识中继与账号体系，云端模型默认关闭或白名单限额开放）。 |
| 6 | **客户端构建时注入变量** | 必需（发版时） | 发行版桌面端（Vite）通过 `VITE_POCKET_OFFICIAL_RELAY_URL=https://<official-domain>` 注入，手机端（Expo）通过 `EXPO_PUBLIC_OFFICIAL_RELAY_URL=https://<official-domain>` 注入；未注入或误填占位域名时客户端自动隐藏官方入口。 |

---

## 二、拿到资源后的标准部署步骤

### 1. 准备宿主机目录与环境变量（仅在目标机执行，不入库）

1. 生成高熵管理员令牌：`openssl rand -hex 32`（仅保存在服务器 `/etc/herdr-pocket/relay.env`，权限 `chmod 600`）。
2. 复制 `deploy/official-hk/relay.official.env.example` 为 `/etc/herdr-pocket/relay.env`，填入真实值：
   - 监听与代理：`POCKET_HOST=127.0.0.1`、`POCKET_PORT=7420`、`POCKET_PUBLIC_URL=https://<official-domain>`、`POCKET_TRUST_PROXY=1`。
   - 内存与背压：`POCKET_CONN_BUFFER_MB=8`、`NODE_OPTIONS=--max-old-space-size=2048`。
   - STUN（可选但推荐）：`POCKET_STUN_PORT=3478`、`POCKET_STUN_HOST=0.0.0.0`、`POCKET_STUN_PUBLIC_URLS=stun:<official-domain>:3478`（防火墙放行 `3478/udp`）。
   - 多租户与防滥用加固：
     - `RELAY_REQUIRE_DEVICE_BIND_PROOF=1`（强制设备绑定所有权证明）
     - `RELAY_TELEMETRY_REQUIRE_AUTH=1`（遥测写入需鉴权、统计查询仅限管理员）
     - `RELAY_TELEMETRY_RATE_LIMIT_PER_MIN=60`（单 IP 遥测写入限流）
     - `RELAY_MAX_CONNECTIONS_PER_IP=24`（Relay 应用层单 IP 并发 WebSocket 上限，与 Nginx `limit_conn` 双重保护）
     - `RELAY_TENANT_RELAY_BITRATE_BPS=262144`（单租户二进制流限速 256 KiB/s）
   - OAuth 2.0：填入 GitHub / Google Client ID 与 Secret，并配置：
     `RELAY_OAUTH_ALLOWED_REDIRECT_URIS=https://<official-domain>/v1/auth/oauth/github/callback,https://<official-domain>/v1/auth/oauth/google/callback,herdrpocket://auth/callback`
   - OSS/CDN：首期建议保持 `RELAY_OSS_PROVIDER=none` 与 `RELAY_OSS_RELEASE_REDIRECT_ENABLED=0`；待私桶凭据与上传端点实测通过后再单独开启私桶 E2EE 分流。

### 2. 启动 Relay 服务（二选一）

- **方案 A：Docker Compose（推荐）**
  - 使用 `deploy/official-hk/docker-compose.official.yml`，仅映射 `127.0.0.1:7420:7420` 与 `3478:3478/udp`（若宿主机已有 Nginx，不启用 compose 中的 Caddy profile）。
  - 确认容器数据卷目录归属 UID `1000:1000`（与镜像内置非 root 用户一致），避免只读文件系统下 SQLite 无法写入。
- **方案 B：宿主机 systemd**
  - 确认宿主机 Node.js 版本 `>= 22.18`，安装 `deploy/official-hk/herdr-pocket-relay.official.service` 并 `systemctl enable --now`。

### 3. 配置反向代理与 TLS

- **已有宿主机 Nginx（共存模式）**：参考 `deploy/official-hk/nginx.official-coexist.conf` 为 `<official-domain>` 新增独立 `server` 块，配置 HTTPS 证书、WebSocket `Upgrade`/`Connection` 头、`proxy_buffering off`、`client_max_body_size 32m` 及单 IP 并发连接限制；执行 `nginx -t && systemctl reload nginx`。
- **独立纯净主机**：可使用 `deploy/official-hk/Caddyfile.official` 自动签发 TLS 证书并反代至 `relay:7420`。

### 4. 上线前真机与接口验收（Smoke Check）

1. **健康与边界检查**：
   - `GET https://<official-domain>/v1/health` 返回 `ok: true`；
   - `GET https://<official-domain>/v1/auth/providers` 显示已启用的 OAuth 提供方；
   - `GET https://<official-domain>/v1/security/boundary` 返回 `holdsE2eeDecryptionKeys: false` 与 `serverCanDecrypt: false`。
2. **未授权防护检查**：
   - 无凭据访问 `GET /v1/telemetry/stats` 返回 `403`；携带管理员 Bearer 令牌返回 `200`；
   - 无凭据访问 `POST /v1/telemetry/events` 返回 `401`。
3. **双账号端到端验证**：
   - 使用两个真实 OAuth 账号分别登录，确认回调跳转到 `herdrpocket://auth/callback#sessionToken=...`（令牌仅在 `#fragment` 中）；
   - 账号 A 注册查看端设备、签发主机配对码并连接一台测试主机；
   - 账号 B 确认看不到账号 A 的设备，尝试绑定/访问账号 A 的设备或 E2EE 密文块均返回统一不透明拒绝错误；
   - 确认宿主机 `relay.db` 备份定时任务与磁盘空间告警就绪。
4. **客户端发版接入**：
   - 在桌面端与手机端正式发行 CI Secrets 中分别设置 `VITE_POCKET_OFFICIAL_RELAY_URL` 与 `EXPO_PUBLIC_OFFICIAL_RELAY_URL` 为 `https://<official-domain>`，重新打包并验证首屏默认展示「官方服务器登录」、自托管已折叠在「高级」选项内。
