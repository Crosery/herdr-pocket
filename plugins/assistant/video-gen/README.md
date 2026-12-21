# AI 生视频（video-gen）

支持文生视频、图生视频、首尾帧控制、异步任务状态轮询与多镜头分镜表规划；可直接引用 `image-gen` 产出的媒体资产或自动联动生成首帧图片。

## 工具清单

- `video_generate`：提交文生/图生/首尾帧视频任务（支持 `autoGenerateFirstFrame: true` 跨插件调用 `image_generate`）。
- `video_job_status`：轮询任务进度并在完成后自动落盘 MP4 资产。
- `video_storyboard`：离线生成多镜头分镜结构 JSON。
