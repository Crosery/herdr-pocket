# 改动地图：先看依赖，再领写入范围

开工时记录分支、基线 SHA、负责的用例和文件。两个任务同时需要改总入口、启动装配或锁文件时，由一人集成这些文件，其他人只交付领域模块和同包回归。

```sh
pnpm verify:architecture --focus packages/protocol/src/modelSwitch.ts
pnpm verify:architecture --base HEAD
pnpm verify:architecture --base HEAD --json
```

第一条列出当前源文件的直接使用者、依赖、违规边和相关包的类型检查；它不推断动态运行时调用方。第二条检查工作树相对 HEAD 的变化，已提交的分支需传入分叉点 SHA。PR 使用基线提交，不读可手改的分数快照。全量对比另跑 `pnpm verify:benchmark`，它会重建前一版和候选版，必须独占测量窗口。

## 找改动位置

| 要改的行为 | 首选入口 | 不应引入的耦合 |
| --- | --- | --- |
| 消息、事件顺序和设备 | `packages/protocol/src/{agentIdentity,eventOrder,deviceContracts,sessionContracts}.ts` | 协议内部不回引 `index.ts`；不引应用或客户端包 |
| 新 RPC | 先写领域请求/结果类型，再在 `protocol/src/index.ts` 的 `RpcMethods` 绑定，参见 `fileReadContract.ts` | 不复制请求形状；更新转发、处理、客户端、模拟端和跨端契约 |
| 两端共用的渲染前计算 | `packages/viewer-core/src/{streamStep,streamMarkdown,hostMetrics}.ts` | 不持有 UI 生命周期、网络、持久化或应用单例 |
| 隔离的客户端或插件 | `protocol/src/public/` 的 conversation、phone-*、appearance、viewer、plugin-sdk、plugin-readiness、demo | 包入口必须在 exports 显式声明。独立客户端可引用其物理入口，不能穿透到具体实现；禁止通配放开整个目录 |
| 中继业务 | `apps/relay/src/assistant/assistantPorts.ts`、`configContract.ts`、`pluginContracts.ts` | 适配器只接收所需能力，不回引持有整轮状态的协调器 |
| 主机 | `apps/hostd/src/{screenContext,filePolicy,modelCatalogParsers,sessionRestoreContract}.ts` | 文件、模型、终端的策略不依赖整台主机或网络实例 |
| 桌面 | `desktopRelayFeatures.ts` 装配 `relayLifecycle.ts`；`workspaceAccess.ts` 由外壳提供 | 底层链接、通知和传输不装载 UI；未挂载时不能谎报导航成功 |
| 移动 | `assistantTransport.ts` 承担请求；`mobileWorkspaceSession.ts` 管理副本；`mobileWorkspaceActions.ts` 负责装配 | 同一设置存储只拥有一份副本与写队列。切号时不得提交旧响应 |

新功能沿用现有业务目录，就近放置契约、纯计算、外部适配器和装配入口，按实际需要创建，不为凑目录或行数拆分。共享契约从使用者需要的最小形状出发；协议只能提供产品契约，不能依赖具体终端。依赖从装配层指向业务和端口，外部实现由入口接入。

## 合入检查

1. 保留旧入口、既有断言和测试标题。先写失败场景，覆盖错误后恢复和切换上下文；共享包还要跑两端原有调用方测试。无设备证据时标明未验。
2. `pnpm verify:fast --filter viewer-core` 检查共享算法。运行受影响包测试、`pnpm verify:guard`、`pnpm verify:hygiene` 和 `pnpm verify:pr --base <分叉点>`。只改动自己的行数上限，且只能向下锁定。
3. 新增违规边逐条阻断，不能用删除其他旧边抵扣。静态图包括类型、重导出和字面量动态导入，不覆盖动态计算的地址、原生调用图、运行时正确性或完整业务验收。缺失文件和解析错误不是零违规。
4. 合并后基于同一 SHA 重验。按新场景补断言，不用空测试或只读源码正则代替交互。架构分不是发版许可。完整证据见[质量门禁](../benchmarks/quality-gate.md)。

### 遗留边界

`desktop/src/lib/markdown.tsx` 仍需要独立渲染 `MermaidDiagramBlock`，即使没有启动应用也要保留图表和弹窗交互。迁移前覆盖独立加载、流式更新、主题切换和键盘关闭；不要通过改名、动态拼路径或再套一层导出消除告警。超长文件优先按有独立行为的用例拆，先检查体积榜和真实调用者。
