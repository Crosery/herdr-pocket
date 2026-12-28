# Herdr Pocket 界面设计与组件索引

先读[组件与视觉一致性强制规范](./ui-component-rules.md)，再按本页选组件、检查行为。组件必须表达操作和状态，不靠颜色、动效或悬停气泡单独传达含义。

## 组件规范索引

| 场景 | 使用 | 约束 |
| --- | --- | --- |
| 表单、开关、选择、按钮、弹窗 | [PocketUI](../../apps/desktop/src/components/PocketUI.tsx) 的 `PocketInput`、`PocketTextarea`、`PocketCheckbox`、`PocketSwitch`、`PocketSelect`、`PocketButton`、`PocketIconButton`、`PocketModal` | 复用焦点、键盘和弹层管理；不用系统下拉、复选框、确认框。图标按钮有可读名称。 |
| 对话内临时选择 | [PocketModelPopover、PocketActions](../../apps/desktop/src/components/PocketMotion.tsx) | 选择模型和推理时先编辑、后应用；话题菜单显示当前项。遮挡原生表面，留出视口边距。 |
| 展开设置、展示步骤 | [PocketDisclosure、PocketTraceMotion](../../apps/desktop/src/components/PocketMotion.tsx) | 控制展开状态，观测内容自然高度。步骤仅展示可核实的操作和结果，不把思考状态伪装成操作。 |
| 主助理和直聊 | [AssistantView](../../apps/desktop/src/views/AssistantView.tsx)、[CollabBotDirectStage](../../apps/desktop/src/components/CollabBotDirectStage.tsx) | 共用同一个画布、消息行、附件和输入器。独立维护身份、历史和草稿，显式返回主助理或助理列表。 |
| 群聊 | [CollabGroupStage](../../apps/desktop/src/components/CollabGroupStage.tsx) | 不列出直聊话题；按发言人显示头像，合并等待提示，不吞掉任何成员的回复。 |
| 头像与反馈 | [ConversationPresence](../../apps/desktop/src/components/ConversationPresence.tsx) | 六套形象与新头像共用状态优先级。仅本人头像可用动态媒体；思考、等待、进度使用文字和矢量。 |
| 档案与权限 | [CollabBotConfigPanel](../../apps/desktop/src/components/CollabBotConfigPanel.tsx)、[CollabBotModelControls](../../apps/desktop/src/components/CollabBotModelControls.tsx) | 标清影响对象、执行位置和授权边界；私有记忆不进入列表、群聊或标题。更改后以服务端回读为准。 |

## 空间与命中

- 以 **4px** 为间距标尺：图标与附属信息 4px，同组操作 8px，字段间 12px，卡片内边距 16px，大区块 24px。1px 描边与光学校正不作为排版单位。
- 优先用间距、字重和表面层次分组，不在每一行堆硬分割线。正文与输入器沿同一中轴；身份条让长名称先收缩，返回、设置和发送保留位置。
- 独立操作区至少 **44pt × 44pt**；桌面按 44 个逻辑 CSS 像素验收。保留图标本身的尺寸与笔画，增加内边距、标签或按钮外框，不放大图案、不让相邻热区重叠。切换和复选的可点击文字与控件共用热区。
- 先让组件依据自身容器换行、再减少非关键装饰。长标识提供完整值，正文允许断行，滚动只发生在明确的内容区。弹窗外框不随子页跳变。
- 吸顶标题与滚动视口顶缘相接，使用完整不透明的主题表面覆盖全宽，间距放在同级分组之间。检查高像素密度下的左右边缘与顶部。

## 颜色、内容与可逆性

- 明暗主题均用语义令牌：主文 `--ink`、次级 `--muted`、操作 `--accent-text`、背景 `--surface`。不硬编码纯黑、纯白，不以表情符号代替功能图标。
- **WCAG 2.2 AA，普通文本对比度至少 4.5:1**。本项目将同一目标用于可读辅助文字、占位符、按钮标签与状态提示。在实际底色上合成透明层后测量；仅检查变量名不能证明对比度。焦点、非文本图形及控件边界与相邻颜色至少 3:1。
- 输入框要有可识别的标签。组合输入期间不提交；键盘可进出选择器、对话框、输入器。关闭上层弹窗不应丢失下层输入；窄屏始终提供显式的单击返回。
- 停用、移除、忘记分别说明后果。放弃编辑和清空记忆须二次核对，删除需核对当前名字；档案版本冲突不覆盖。网络失败保留可重试的内容，不切换到未选择的电脑或服务商。

## 运动与验收

- [PocketMotionScope](../../apps/desktop/src/components/PocketMotion.tsx) 统一弹簧参数。位移、微缩和展开服务于层级变化；高度取真实内容尺寸，不逐帧更新组件状态。等待符号用短笔画、眨眼和轻微起伏，状态文字始终可读。
- `prefers-reduced-motion: reduce` 下直接呈现终态；`.v3-tab-layer.is-hidden`、`data-window-hidden="1"`、不可见文档和停放的画布停止非必要运动。离屏步骤不持续观察高度，销毁组件时释放监听和动画。
- 逐项在宽窄视口、明暗主题验证真实点击、键盘、滚动和前进/返回；检查所有可见操作的视口边界与中心命中，核对控制台、请求、焦点和状态转换。伪造点击或只看静态源码不能替代浏览器验证。
- 自动化入口：[会话与控件回归](../../apps/desktop/test/v0347-collab-bots-unified-ui.test.ts)、[侧栏吸顶回归](../../apps/desktop/test/v0347-collab-bots-sidebar-sticky.test.ts)、[模型与权限回归](../../apps/relay/test/v0347-collab-bots-model-and-crud.test.ts)。发布前还须执行[完整交互验收](../qa/AGENT-UI-UX-ACCEPTANCE-PROMPT.md)。
