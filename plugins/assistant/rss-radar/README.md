# RSS 热点雷达（rss-radar）

通过内置 SSRF 防护的 `ctx.fetchSafe` 拉取公开 RSS 2.0 / Atom 1.0 订阅源并按主题去重聚合，可被 `schedule-brief` 等插件直接跨插件联动调用。

## 工具清单

- `rss_fetch_feed`：拉取并解析单个公开 RSS/Atom 源。
- `rss_digest_topics`：聚合多源或条目列表并按主题过滤去重。
