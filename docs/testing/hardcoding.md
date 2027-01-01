# JS / TS 硬编码检查

在仓库根目录运行。使用 apps/mobile 已锁定的 ESLint 9 与 Expo 预设提供的 TypeScript 插件，先在该包执行 pnpm install --frozen-lockfile。检查不加载业务代码或项目的 ESLint 配置。

~~~sh
node scripts/verify/hardcoding.mjs --base HEAD
node scripts/verify/hardcoding.mjs --base <PR共同祖先提交> --json
node scripts/verify/hardcoding.mjs --full --json
node --test tests/guardrails/hardcoding.test.ts
~~~

- **范围**：默认直接比较指定 Git 提交（默认 HEAD）与当前工作树，包含已提交、已暂存、未暂存及未被 Git 忽略的未跟踪源码。PR 使用调用方确定的共同祖先。--full 另盘点未改文件，仍只阻断新增命中。覆盖仓库内 JS、TS 及 JSX、TSX、CJS、MJS、CTS、MTS，包括 admin、测试和脚本；排除依赖、构建输出、缓存、覆盖率目录及按路径命名的生成、压缩产物。
- **阻断**：no-restricted-syntax 查直接写入常用计时器或等待调用的非零数字、本机用户目录，以及测试、夹具或脚本内的固定监听端口和回环地址端口。端口 0 留给系统分配，零时长的事件循环让步允许使用。禁用文件内 ESLint 配置，新增禁用注释本身也会阻断。优先等待可验证的事件或状态，使用临时目录和动态端口。
- **盘点**：@typescript-eslint/no-magic-numbers 的 before / after / added / removed 是 ESLint 规则命中数，不是全部数字，也不是确定缺陷数。忽略 -1、0、1 和数组下标；普通数字不直接拒绝。协议、排版与时间单位等常量仍需说明来源或理由，给数字取名不能证明其合理。静态检查不推断动态地址、别名、复杂数据流或产品语义。
- **比较方式**：按相对路径、规则和语法上下文摘要逐次匹配。空行或缩进变化不消耗额外额度；新增副本、改值、改分支或跨文件转移不能用别处减少的数量抵消。报告只给相对路径、位置、规则和计数，不回显源代码、字面量、原始诊断或环境变量。
- **退出码**：0 无新增阻断项；1 有新增阻断项；2 未能完成分析（例如依赖缺失、基线无效、语法错误、不支持的索引状态或源文件链接）。失败时不能将数字当作完整盘点结果。
