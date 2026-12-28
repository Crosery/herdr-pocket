# Herdr Pocket Official Relay Hardened Deployment (4 vCPU · 4 GiB RAM · 20 Mbps)

本目录提供面向 **4 核 4G、20 Mbps 公网带宽** 的官方中继节点（Relay）生产加固部署模板，全部使用中性占位域名与变量（`pocket.example.com`、`cdn.pocket.example.com`、`example-bucket`），严禁将任何真实密钥、域名或服务器地址提交进仓库。

## 1. 控制面、零知识内容面与云端明文边界（如实披露）

| 平面 | 覆盖能力 | 密钥与明文边界 |
| :--- | :--- | :--- |
| **控制面（Control Plane）** | GitHub / Google OAuth 2.0 登录会话、租户与设备归属绑定、速率与带宽配额、白名单无内容延迟埋点 | 仅存会话令牌 SHA-256 哈希，绝不存第三方 OAuth Access/Refresh Token；**绝不自动解锁任何端到端加密密钥** |
| **零知识内容面（E2EE Content Plane）** | `atmamis.e2ee.v1`（XChaCha20-Poly1305 + 规范 AAD + HMAC-SHA256 盲索引）密文库、对象存储密文分流、受加密房间 | 密钥完全由客户端主密钥派生并留在终端；Relay 与对象存储只保存密文 Blob 与密文 SHA-256，服务器即使被完整脱库也无法解密 |
| **云端明文功能（显式声明）** | 可选开启的云端托管助理 LLM 调用与语音转写 | 需要云端推理服务读取对应请求内容，**不属于端到端加密路径**，可通过 `/v1/security/boundary` 透明查询 |

## 2. 4C4G / 20 Mbps 带宽与内存保护策略

1. **对象存储 + CDN 静态/大文件分流**：通过 `RELAY_OSS_PROVIDER=qiniu`（或 `s3`）将安装包下载（`/v1/releases/download/*` 302 跳转至 CDN）与客户端加密后的大文件直接分流到对象存储与 CDN，避免 50 MB 级大文件占满 20 Mbps 源站带宽。
2. **单账号速率与中继比特率封顶**：
   - `POCKET_CONN_BUFFER_MB=8`：限制单条慢 WebSocket 连接积压，防止单个弱网终端拖垮 4 GiB 内存。
   - `RELAY_TENANT_RELAY_BITRATE_BPS=262144`（约 2 Mbps/账号）与 `RELAY_OSS_TENANT_BANDWIDTH_BYTES_PER_HOUR`：防止单账号刷流量打满 20 Mbps 出口。
   - 文件浏览优先使用 `/v1/files-fast/list`（`ETag` / `If-None-Match` 304 协商）与 `/v1/files-fast/stream`（原始二进制分块，消除 Base64 33% 膨胀）。
3. **进程与容器隔离**：
   - Docker 模板启用 `read_only: true`、非 root UID `10001`、`cap_drop: [ALL]`、`no-new-privileges`、`mem_limit: 2560m`、`pids_limit: 256`。
   - systemd 模板启用 `MemoryHigh=2048M`、`MemoryMax=2560M`、`ProtectSystem=strict`、`NoNewPrivileges=true`。

## 3. 快速部署步骤

1. **应用内核网络与连接数加固**：
   ```sh
   sudo cp sysctl-limits.conf /etc/sysctl.d/99-herdr-pocket-relay.conf
   sudo sysctl --system
   ```
2. **准备机密环境变量（仅在目标主机本机填写，权限 600）**：
   ```sh
   sudo install -d -m 750 /etc/herdr-pocket
   sudo cp relay.official.env.example /etc/herdr-pocket/relay.env
   sudo chmod 600 /etc/herdr-pocket/relay.env
   # 编辑 /etc/herdr-pocket/relay.env 填入真实域名、OAuth Client ID/Secret、OSS AccessKey/SecretKey
   ```
3. **选择 Docker Compose 或 systemd 启动**：
   - Docker Compose（推荐）：`docker compose -f docker-compose.official.yml up -d`
   - systemd：`sudo cp herdr-pocket-relay.official.service /etc/systemd/system/herdr-pocket-relay.service && sudo systemctl enable --now herdr-pocket-relay`
4. **配置 Caddy TLS 1.3 反向代理**：
   - 将 `Caddyfile.official` 中的 `pocket.example.com` 替换为实际生产域名后加载到 Caddy。
5. **启动后健康与边界核验**：
   ```sh
   curl -fsS https://pocket.example.com/v1/health
   curl -fsS https://pocket.example.com/v1/security/boundary
   curl -fsS https://pocket.example.com/v1/auth/providers
   ```
