# AI 生视频（video-gen）

为 Atmamis 提供多协议异步生视频、首尾帧联动、分镜规划与可播放媒体交付校验能力：

- `video_generate`：支持 `text2video` / `image2video` / `keyframes`（首尾帧）及 `autoGenerateFirstFrame=true` 自动联动 `image-gen` 生成首帧；首/尾帧同时支持插件生成图（`med_*`）与用户上传图片附件（`att_*`），并前置校验必须为有效光栅图片且满足模式必填要求。
- `video_job_status`：轮询异步任务状态，按任务层优先解析嵌套状态与失败原因，自动过滤 `files` 中的封面/缩略图，按 `jobId` 复用已完成视频资产避免重复落盘与重复附件。
- `video_storyboard`：离线零依赖拆解多镜头分镜脚本（镜头运动、节奏、提示词与转场）。

## 协议兼容性与安全保障

- **OpenAI 兼容（`openai_compat`）**：默认调用 `POST {root}/videos/generations` 与 `GET {root}/videos/generations/:id`（纯域名自动补全 `/v1`）；若路由返回 `404`/`405` 且非首尾帧模式，自动回退标准 `POST {root}/videos`（带首帧时自动使用 `multipart/form-data` 上传 `input_reference`）、`GET {root}/videos/:id` 与认证拉取 `GET {root}/videos/:id/content`。若主路由 `404` 且含尾帧（`keyframes`），显式拒绝并说明 `/videos` 协议限制，绝不静默丢弃尾帧。复用助理凭据时仍严格受限主端点范围，不扩大凭据权限。
- **异步 HTTP（`async_http`）**：默认调用 `POST {root}/jobs` 与 `GET {root}/jobs/:id`；若返回 `404`/`405` 则回退 `POST {root}/tasks` 与 `GET {root}/tasks/:id`，兼容嵌套 `task_id` / `task_status`（`SUBMITTED` / `IN_PROGRESS` / `SUCCESS` / `FAILURE` / `CANCELLED`）与 `output` / `task_result` / `files` 产物结构。
- **幂等防重与中止保护**：所有提交携带确定性 `Idempotency-Key`；同轮重复调用或回执超时（结果未知）阻止盲目二次提交，用户新轮次、不同参数或显式 `regenerate=true` 正常重新提交；用户停止回复后立即传播 `AbortSignal` 中止请求并禁止迟到媒体落盘，同时记录已受理任务号供追查。
- **可播放媒体校验**：真实交付路径严格解析 MP4（`ftyp` + 完整 `moov` 视频轨 `vide` + 非空样本表 + `mdat`/`moof`）与 WebM（`EBML` + `Segment` + `Tracks(TrackType=1)` + `Cluster`），拒绝截断文件、纯音频文件、错误页与敏感信息回显。
