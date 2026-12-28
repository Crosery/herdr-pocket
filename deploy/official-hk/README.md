# Herdr Pocket Official Relay Hardened Deployment (4 vCPU · 4 GiB RAM · 20 Mbps)

本目录提供面向 **4 核 4G、20 Mbps 公网带宽** 官方中继节点（Relay）的生产加固部署模板，全部使用中性占位域名与变量（`official.atmamis.example`、`cdn.official.atmamis.example`、`example-e2ee-private-bucket`），严禁将任何真实密钥、域名、IP 或服务器凭据提交进仓库。

## 1. 控制面、零知识内容面与云端明文边界（如实披露）

| 平面 | 覆盖能力 | 密钥与明文边界 |
| :--- | :--- | :--- |
| **控制面（Control Plane）** | GitHub / Google OAuth 2.0 登录会话、设备归属证明绑定（`RELAY_REQUIRE_DEVICE_BIND_PROOF=1`）、速率与带宽配额、白名单无内容延迟埋点 | 仅存会话令牌 SHA-256 哈希，绝不存第三方 OAuth Access/Refresh Token；回调通过 URL `#fragment` 回传，绝不写入服务端访问日志；**绝不解锁任何端到端加密密钥** |
| **零知识内容面（E2EE Content Plane）** | `atmamis.e2ee.v1`（XChaCha20-Poly1305 + 规范 AAD + HMAC-SHA256 盲索引）密文库、私有对象存储密文分流、受加密房间 | 密钥完全由客户端主密钥派生并留在终端；Relay 与私有 OSS 桶只保存密文 Blob 与密文 SHA-256，服务器即使被完整脱库也无法解密 |
| **云端明文功能（显式声明）** | 可选开启的云端托管助理 LLM 调用与语音转写 | 需要云端推理服务读取对应请求内容，**不属于端到端加密路径**，可通过 `/v1/security/boundary` 透明查询 |

## 2. 4C4G / 20 Mbps 带宽、内存与安全加固要点

1. **公私 OSS 桶隔离，绝不误断应用内更新**：
   - 私有 E2EE 密文桶配置 `RELAY_OSS_PRIVATE_CDN_ORIGIN`（仅签发短效 `?e=&token=` 下载地址），**绝不会**触发 `/v1/releases/download/*` 的 302 跳转。
   - 仅当已建立公开 Release CDN 同步链并显式配置 `RELAY_OSS_RELEASE_PUBLIC_BASE_URL` 且将 `RELAY_OSS_RELEASE_REDIRECT_ENABLED=1` 时，才开启安装包 CDN 302 分流。
2. **跨租户设备绑定归属强校验**：
   - 启用 `RELAY_REQUIRE_DEVICE_BIND_PROOF=1` 后，`POST /v1/tenant/devices/bind` 必须提供匹配 `devices` 表的设备令牌（`deviceToken` 或 `X-Pocket-Device-Token`）或设备自认证，阻断跨租户设备抢注。
3. **边缘限流、内存与连接保护**：
   - `nginx.official-coexist.conf` 在边缘侧强制单 IP 最大并发连接 `limit_conn herdr_pocket_conn 24`、控制面 `64k` body 封顶与限流、`client_max_body_size 32m`，并对 `/v1/portal-fs/stream` 与 `/v1/files-fast/` 关闭缓冲和 `gzip`（保真强 `ETag` / `Range 206`）。
   - `POCKET_CONN_BUFFER_MB=8` 与 `RELAY_OSS_MAX_QUOTA_TENANTS=4096` 防止慢连接与内存 Map 无限膨胀拖垮 4 GiB 宿主机。
4. **容器与进程最小权限**：
   - Docker 模板以非 root UID `1000:1000`（与镜像 `/data` 属主一致）+ `HOME=/data` + `read_only: true` + `cap_drop: [ALL]` + `no-new-privileges` 运行，并开放 RFC 5389 UDP STUN（`3478/udp`）。
   - systemd 模板以 `StateDirectory=herdr-pocket` + `Environment=HOME=/var/lib/herdr-pocket` 与 `ProtectHome=true` 保持状态目录一致性。

## 3. 快速部署（优先：已有 Nginx 主机零冲突共存模式）

适用于宿主机已有 Ubuntu Nginx（占用 80/443）的生产环境，**严禁启用 Caddy 抢占 80/443**：

```sh
# 1) 应用内核网络加固（BBR / SYN Cookies / 4G 缓冲封顶）
sudo cp sysctl-limits.conf /etc/sysctl.d/99-herdr-pocket-relay.conf
sudo sysctl --system

# 2) 仅在目标主机准备机密环境文件（权限 600，替换为真实域名与凭据）
sudo install -d -m 750 /etc/herdr-pocket
sudo cp relay.official.env.example /etc/herdr-pocket/relay.env
sudo chmod 600 /etc/herdr-pocket/relay.env
# 编辑 /etc/herdr-pocket/relay.env：替换 official.atmamis.example 并填入 POCKET_ADMIN_TOKEN 等

# 3) 启动 Relay（默认仅监听 127.0.0.1:7420 + 3478/udp，不启动 Caddy，零 80/443 冲突）
docker compose -f docker-compose.official.yml up -d

# 4) 放行 STUN UDP 3478（如启用防火墙）
sudo ufw allow 3478/udp

# 5) 接入现有宿主机 Nginx（独立 server 块，所有 zone/map/upstream 带 herdr_pocket_ 前缀零冲突）
sudo cp nginx.official-coexist.conf /etc/nginx/sites-available/herdr-pocket-official.conf
# 将文件中的 official.atmamis.example 与证书路径替换为生产域名后再启用：
sudo ln -sf /etc/nginx/sites-available/herdr-pocket-official.conf /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
```

## 4. 备选部署模式

- **全新空主机（独立 Caddy 自动 HTTPS 模式）**：
  将 `Caddyfile.official` 中的 `official.atmamis.example` 替换为生产域名（Docker 桥接网络内上游已配置为 `relay:7420`），然后运行：
  ```sh
  docker compose -f docker-compose.official.yml --profile caddy up -d
  ```
- **宿主机 systemd 直跑模式**（要求宿主机安装 `/usr/bin/node >= 22.18` 与完整 workspace 依赖）：
  ```sh
  sudo cp herdr-pocket-relay.official.service /etc/systemd/system/herdr-pocket-relay.service
  sudo systemctl daemon-reload && sudo systemctl enable --now herdr-pocket-relay
  ```
  若宿主机同时用 bare-metal Caddy 反代 systemd Relay，请将 `Caddyfile.official` 中 `relay:7420` 改为 `127.0.0.1:7420`。

## 5. 上线前健康与安全边界核验

```sh
curl -fsS https://official.atmamis.example/v1/health
curl -fsS https://official.atmamis.example/v1/security/boundary
curl -fsS https://official.atmamis.example/v1/auth/providers
curl -fsS https://official.atmamis.example/v1/oss/config
```

预期检查项：
- `/v1/health` 返回 `ok: true` 且 `stun` 显示 UDP 3478 正常、`relayStunUrls` 包含 `stun:<domain>:3478`。
- `/v1/security/boundary` 明确区分控制面、零知识内容面与云端明文功能。
- `/v1/oss/config` 在未配置公开安装包桶时 `releaseCdnRedirectEnabled` 为 `false`。
- GitHub / Google OAuth App 回调 URL 已登记 `https://<domain>/v1/auth/oauth/{github,google}/callback`，客户端深链统一使用 `herdrpocket://auth/callback`。
