# Review 记录：`@escyezi/half` MVP 框架与示例应用

对应提案：[half.md](../../proposal/half.md)、[config.md](../../proposal/config.md)、[supervisor.md](../../proposal/supervisor.md)  
审查基线：`feat/half-dev` 工作区未提交变更（`packages/half`、`apps/example` 及根配置更新）  
日期：2026-12-24  
状态：待逐项讨论

---

## 1. 审查范围与基线结论

### 1.1 审查范围
- 框架代码：[index.ts](../../../packages/half/src/index.ts)、[application.ts](../../../packages/half/src/application.ts)、[bootstrap.ts](../../../packages/half/src/bootstrap.ts)、[config.ts](../../../packages/half/src/config.ts)、[plugins.ts](../../../packages/half/src/plugins.ts)、[services.ts](../../../packages/half/src/services.ts)、[supervisor.ts](../../../packages/half/src/supervisor.ts)
- 框架文档与单测：[packages/half/README.md](../../../packages/half/README.md)、[application.test.ts](../../../packages/half/test/application.test.ts)、[packages/half/package.json](../../../packages/half/package.json)
- 示例应用：[apps/example/main.ts](../../../apps/example/main.ts)、[sdk.ts](../../../apps/example/sdk.ts)、[config.toml](../../../apps/example/config.toml)、`plugins/*`、[example.test.ts](../../../apps/example/test/example.test.ts)
- 提案与对照基线：[half.md](../../proposal/half.md)、[config.md](../../proposal/config.md)、[supervisor.md](../../proposal/supervisor.md)、[packages/zero/src/layer1/host.ts](../../../packages/zero/src/layer1/host.ts)，并对照 `uni` 仓库现有的启动、配置、日志与插件加载实现。

### 1.2 基线检查
| 检查项 | 命令 | 结果 |
| --- | --- | --- |
| 格式化 / 类型 / 架构 / Lint / 死代码 | `bun run lint` | 通过（108 files 已格式化；`zero`/`half`/`example` 均无类型与 oxlint 告警；`sheriff verify` 与 `knip-bun --production` 全绿） |
| 全量测试 | `bun run test` | 通过（`zero` 261 pass、`half` 11 pass、`example` 8 pass） |
| `packages/half` 单测覆盖率 | `bun --cwd packages/half test --coverage` | `application.ts` / `bootstrap.ts` / `services.ts` / `supervisor.ts` 100% Lines；`config.ts` 87.95% Lines；`plugins.ts` 84.62% Lines（未覆盖分支见 `I-09`） |

### 1.3 总体评价
Half MVP 整体边界克制、代码简洁，几个核心设计亮点值得保留：
- **极轻的 Layer 3 封装**：完全通过 `@escyezi/zero` 公开 API 构建，不侵入 Zero 的 Layer 0–2 边界；`apps/example` 中业务插件仅 12～24 行，开发体感干净。
- **配置服务归属 `half:runtime`**：由内置插件统一注册各插件的 `config.service`，使带配置的业务插件依然可以是 Zero 的纯扩展（`removable: true`）；Service Token 无状态，同进程多 `createHalfApp()` 实例天然隔离配置。
- **启动前移校验与脱敏意识**：跨 source 先查 ID 冲突再筛选；禁用插件同时跳过 `config.ts` 与 `plugin.ts`；先全量校验配置再导入 `plugin.ts`；TOML 解析、Valibot 校验与 transform 异常均有脱敏意识；`boot` / `start` 中途取消的回滚路径测试思路清晰。

---

## 2. 审查清单总览

### 2.1 实现缺陷与边界问题

| 编号 | 级别 | 类别 | 位置 | 摘要 | 状态 |
| --- | --- | --- | --- | --- | --- |
| **I-01** | Medium | 契约偏差 | [application.ts#L32](../../../packages/half/src/application.ts#L32) | 默认 Logger 直接使用原生 `console`，显式传入 `undefined` 时会打印 `undefined`，且泄露完整 `Console` 对象 | 待讨论 |
| **I-02** | Medium | 进程信号 / 停机 | [application.ts#L34-L65](../../../packages/half/src/application.ts#L34-L65) | `SIGINT`/`SIGTERM` 监听直到停机结束才移除，二次信号无法强制退出卡住的 `onStop`，也未接入 `host.shutdown({ signal })` | 待讨论 |
| **I-03** | Medium | 生命周期 / 死锁风险 | [supervisor.ts#L11-L21](../../../packages/half/src/supervisor.ts#L11-L21) | 占位 `Supervisor.signal` 在 `onDispose` 才中止，晚于所有 `onStop`，用于优雅停机排空会死锁 | 待讨论 |
| **I-04** | Medium | 诊断体验 | [config.ts#L48-L57](../../../packages/half/src/config.ts#L48-L57)、[config.ts#L129-L134](../../../packages/half/src/config.ts#L129-L134) | 配置校验错误裁切过狠，丢弃自定义消息且易产出晦涩文案（如 `expected never` / `expected >=1`）；TOML 语法错丢失行号 | 待讨论 |
| **I-05** | Medium | 配置边界 | [config.ts#L34-L46](../../../packages/half/src/config.ts#L34-L46)、[config.ts#L86-L147](../../../packages/half/src/config.ts#L86-L147) | 未禁止保留路径 `plugins`；`snapshot()` 缺循环引用与非有限数检查；未约束 `undefined` 输出与表语义；未明确父子路径重叠策略 | 待讨论 |
| **I-06** | Medium | 副作用 / 可配置性 | [bootstrap.ts#L39-L45](../../../packages/half/src/bootstrap.ts#L39-L45) | `mkdir(dataDir)` 在配置加载前无条件执行，且路径写死为 `join(root, "data")` 不可覆盖 | 待讨论 |
| **I-07** | Low | 取消归因 | [application.ts#L50-L58](../../../packages/half/src/application.ts#L50-L58) | 依赖 `error.cause === signal.reason` 严格引用相等，第三方库包装后的 `AbortError` 会被误判为启动失败 | 待讨论 |
| **I-08** | Low | 插件发现与诊断 | [plugins.ts#L25-L118](../../../packages/half/src/plugins.ts#L25-L118) | `directorySource` 忽略软链接目录；内存来源报错硬编码 `config.ts`/`plugin.ts`；含 `.` 插件 ID 在 TOML `[plugins]` 需加引号 | 待讨论 |
| **I-09** | Low | 测试盲点 | [application.test.ts](../../../packages/half/test/application.test.ts) | `packages/half` 单测未覆盖 `loadToml`、非法/重复配置路径、非普通数据快照、损坏 manifest、保留 ID 冲突与非法导出等分支 | 待讨论 |

### 2.2 架构与设计议题

| 编号 | 主题 | 核心问题 | 状态 |
| --- | --- | --- | --- |
| **A-01** | Supervisor 模型与边界 | 连接型资源两段停机 vs 后台循环任务；启动就绪语义；单点失败隔离；与动态 `mount`/`unmount` 排空的协同 | 待讨论 |
| **A-02** | 配置机制演进权衡 | `configService` 全局表与密钥隔离；Valibot 绑定 vs 可视化编辑器 Schema 反射；默认全开 vs opt-in 插件；动态启用新插件的配置通道 | 待讨论 |
| **A-03** | Logger 初始化与作用域 | 日志配置依赖 `config.toml` / `dataDir` 的鸡生蛋问题；缺少 `child` / 组件级标识 | 待讨论 |
| **A-04** | `Application` 边界与可观测性 | 黑盒 `run()` vs 暴露 `start`/`stop`/`inspect`；Zero `onEvent` 日志桥接；集成测试与热插拔操作入口 | 待讨论 |
| **A-05** | `manifest.json` 与未知配置段 | 目录名 / 插件 ID / 配置路径三者解耦导致拼错配置段静默失效；`manifest.json` 后续承载哪些元数据 | 待讨论 |

---

## 3. 实现问题详情

### I-01：默认 Logger 直接使用 `console` 违背接口契约与提案

**现状**
- [application.ts#L32](../../../packages/half/src/application.ts#L32) 直接使用 `const logger = options.logger ?? console`。
- [services.ts#L13-L18](../../../packages/half/src/services.ts#L13-L18) 定义 `Logger` 为 `debug/info/warn(message, fields?)` 与 `error(message, error?, fields?)`。
- [half.md#L97-L99](../../proposal/half.md#L97-L99) 约定默认实现「仅传消息时只打印消息」。

**影响**
- 业务封装层转发可选参数时（如 `logger.info(msg, fields)` 在 `fields === undefined` 时，或 `logger.error("msg", undefined, { id })`），原生 `console` 会把 `undefined` 作为独立参数打印出来。
- 通过 `loggerService` 向所有插件暴露了全局 `Console` 对象（包含 `table`、`clear`、`trace` 等非契约方法）。

**建议**
- 封装一个轻量的 `consoleLogger`（按 `fields !== undefined` / `error !== undefined` 组装参数调用同名 `console` 方法），仅暴露 `Logger` 接口声明的四个方法。

---

### I-02：二次 `SIGINT`/`SIGTERM` 无法中断卡住的停机，且未利用 `host.shutdown({ signal })`

**现状**
- [application.ts#L34-L35](../../../packages/half/src/application.ts#L34-L35) 在 `run()` 入口注册 `SIGINT`/`SIGTERM` 到 `requestStop`，直到最外层 `finally`（[application.ts#L62-L64](../../../packages/half/src/application.ts#L62-L64)，即 `host.shutdown()` 完成之后）才移除。
- [application.ts#L47](../../../packages/half/src/application.ts#L47) 调用 `await host.shutdown()` 时未传入 `signal`。

**影响**
- 收到第一次信号进入停机后，如果某个插件的 `onStop` 挂死，第二次按 Ctrl+C 仍命中已中止的 `requestStop()`（空操作），用户无法正常强制退出进程。
- 对比 `uni` 现有的 `apps/uni/src/main.ts`：在进入停机清理前即卸载 `SIGINT`/`SIGTERM` 监听，恢复默认强制终止行为。
- Zero Layer 1 专门为 `host.shutdown({ signal })` 提供了中止信号通道，目前未在 Half 中落地（如停机超时或二次信号触发 `stopController.abort()`）。

**建议**
- 讨论停机信号策略：
  1. 至少在首次信号触发后移除进程信号监听（恢复二次 Ctrl+C 强制退出）；
  2. 可选地配合停机超时或二次信号向 `host.shutdown({ signal })` 传递 `AbortSignal`，让 `onStop(signal)` 有机会快速放弃排空。

---

### I-03：占位 `Supervisor` 的 `signal` 绑定在 `onDispose`，存在死锁风险

**现状**
- [supervisor.ts#L11-L21](../../../packages/half/src/supervisor.ts#L11-L21) 在 `half:supervisor` 插件的 `r.service` 中创建 `AbortController`，并在 `ctx.onDispose(() => lifetime.abort())` 中触发中止。

**影响**
- Zero 停机顺序固定为 `onStop`（逆拓扑）→ `unmount`（逆挂载）→ `onDispose`（逆拓扑）。
- `half:supervisor` 是第 2 个注册的内置插件，其 `onDispose` 几乎在所有业务插件的 `onStop`、`unmount`、`onDispose` 全部完成后才执行。
- 尽管注释已提醒「marks final disposal」，但若任何插件按直觉用 `supervisor.signal` 取消后台循环并在 `onStop` 中等待循环退出，就会**必然死锁**。且 `apps/example` 中没有任何插件依赖 `supervisorService`。

**建议**
- 在 `A-01` 确定 Supervisor 真实设计前，先不对外暴露该占位 `signal`（或至少明确其是否应在 `onStop` 阶段触发而非 `onDispose`）。

---

### I-04：配置校验错误裁切过狠，诊断体验受损

**现状**
- [config.ts#L129-L134](../../../packages/half/src/config.ts#L129-L134) 将所有 Valibot 校验失败统一格式化为 `${field} expected ${issue.expected ?? issue.type}`，且使用 `{ abortEarly: true }`。
- [config.ts#L51-L56](../../../packages/half/src/config.ts#L51-L56) 捕获 `Bun.TOML.parse` 异常后统一抛出 `Invalid TOML in ${file}`。

**影响**
- 显式声明的自定义错误消息被完全丢弃，例如 `v.check(..., "min 必须 <= max")` 只能报 `range expected check`，与 [config.md#L13](../../proposal/config.md#L13) 示例（`example.timeoutMs 必须为正整数`）不一致。
- 若干常见 Valibot 校验输出晦涩：`v.strictObject` 多余键报 `foo.bar expected never`；`v.pipe(v.string(), v.nonEmpty())` 报 `auth.token expected >=1`。
- `abortEarly: true` 每次只报第一个失败插件的第一条错误，配置项较多时需反复改一次重启一次。
- TOML 语法错丢失行号，大配置文件排查语法错误困难。

**建议**
- 保持「绝不回显用户原始配置值 / 源码行」原则的同时：
  - 区分 Valibot 默认消息与开发者显式声明的静态自定义消息（可参考 `uni` 的 `apps/uni/src/core/config.ts` 的处理方式，或针对常见 `issue.type` 做清晰映射）；
  - 评估是否汇总所有启用插件的校验错误后一次性报告；
  - 检查 `Bun.TOML.parse` 抛出的错误对象是否携带安全的 `line` / `column` 字段，在不打印源码片段的前提下保留位置信息。

---

### I-05：配置路径与快照处理的边界漏洞

**现状**
- [config.ts#L34-L46](../../../packages/half/src/config.ts#L34-L46)：`defineConfig` 仅校验点分非空、无首尾空白。
- [config.ts#L86-L112](../../../packages/half/src/config.ts#L86-L112)：`section()` 在路径缺失时返回 `{}`；`snapshot()` 递归冻结数组与普通表。
- [config.ts#L114-L147](../../../packages/half/src/config.ts#L114-L147)：`prepareConfig()` 只校验 `sections.has(path)` 精确重名，然后通过 `r.service` 绑定 `config[path]`。

**问题清单**
1. **未保留 `plugins` 路径**：插件可以声明 `defineConfig("plugins", ...)` 或 `defineConfig("plugins.foo", ...)`，与 Half 内置的 `[plugins]` 开关表冲突。
2. **`snapshot()` 缺少循环引用与非有限数保护**：自定义 `configLoader` 或 Valibot `transform`/默认值若包含循环引用会导致栈溢出；`NaN` / `Infinity`（TOML 原生支持 `nan`、`inf`）未像 `uni` 的 `immutableCopy` 那样拦截。
3. **表语义与 `undefined` 输出未对齐**：`section()` 缺失段返回 `{}`，说明配置段约定为表，但 `defineConfig` 类型未约束对象/表类型；如果某 Schema 产出 `undefined`，`prepareConfig` 不拦截，最终会在 `host.boot()` 阶段才以 Zero 内部错误失败（`SERVICE_VALUE_UNDEFINED`）。
4. **父子路径重叠未定义规则**：若插件 A 声明 `bot`、插件 B 声明 `bot.greeting`，精确查重不会报错；但一旦 A 使用 `v.strictObject` 或 `v.record`，两者会在校验期冲突。
5. **绕过 `defineConfig` 的自定义对象**：[plugins.ts#L93](../../../packages/half/src/plugins.ts#L93) 只检查 `typeof config.path !== "string"`，未在 `prepareConfig` 复检路径合法性。

**建议**
- 保留顶层段名 `plugins`；给 `snapshot()` 补上 `ancestors` 环检测与非有限数/非普通值校验；明确 `defineConfig` 是否限定输出为普通表（或至少拒绝 `undefined`）；明确是否禁止父子配置路径重叠。

---

### I-06：`mkdir(dataDir)` 副作用过早且路径不可配置

**现状**
- [bootstrap.ts#L39-L45](../../../packages/half/src/bootstrap.ts#L39-L45) 固定计算 `dataDir: join(root, "data")`，并在调用 `configLoader` 之前无条件执行 `await mkdir(environment.dataDir, { recursive: true })`。

**影响**
- 即使配置读取失败、配置校验不通过、或者应用完全无本地持久化需求（如 `apps/example`，为此专门加了 [apps/example/.gitignore](../../../apps/example/.gitignore) 忽略 `/data/`），启动仍会在磁盘建出空目录。
- `root` 传错时，会在报错找不到 `config.toml` 前先静默创建出错误目录树。
- 生产环境常见「应用代码目录只读 + 数据目录独立挂载卷（如 `/data`）」，目前 `ApplicationOptions` 和配置均无法覆盖 `dataDir`。

**建议**
- 允许覆盖 `dataDir`（例如通过 `ApplicationOptions.dataDir` 或环境变量/启动配置）；
- 延迟到配置校验通过后（或由真正需要落盘的插件按需 `mkdir`）再创建目录，避免启动失败或纯内存应用产生多余磁盘副作用。

---

### I-07：`onStart` 取消归因对 `error.cause === signal.reason` 过于严格

**现状**
- [application.ts#L50-L58](../../../packages/half/src/application.ts#L50-L58) 仅当 `signal.aborted && error instanceof ZeroError && error.code === "START_ABORTED" && error.cause === signal.reason` 时将 `host.start()` 的中止视为正常退出。

**影响**
- 很多标准/三方异步 API（如 `node:events` 的 `once(emitter, "ready", { signal })`、部分 HTTP/DB 客户端）在收到 `AbortSignal` 后会抛出自己新建的 `AbortError`（把 `signal.reason` 放到 `err.cause` 中，而非直接抛出 `signal.reason` 原对象）。
- 此时用户按 Ctrl+C 正常中断启动，Half 会因为 `error.cause !== signal.reason` 将其误判为启动异常，记录 `"Half application failed"` 并以非零状态码退出。

**建议**
- 权衡取消判定规则：例如在判断 `cause === signal.reason` 之外，是否允许检查 `cause` 链上包含 `signal.reason` 或识别标准 `AbortError`（同时保留对「取消期间抛出普通业务错误」的暴露）。

---

### I-08：插件发现与加载细节

**现状与影响**
1. **忽略软链接插件目录**：[plugins.ts#L29](../../../packages/half/src/plugins.ts#L29) 使用 `entry.isDirectory()`，当开发者用软链接把本地插件挂入 `plugins/` 联调时，会被静默忽略。
2. **报错硬编码文件系统路径**：[plugins.ts#L94-L113](../../../packages/half/src/plugins.ts#L94-L113) 报错文案写死 `${origin}/config.ts` 和 `${origin}/plugin.ts`，对内存 `PluginSource`（如 `origin: "inline"`）来说路径并不准确。
3. **插件 ID 与 TOML 裸键规则**：插件 ID 允许包含 `.` 或 `:`，但在 TOML `[plugins]` 中不加引号写 `bot.greeting = false` 会被解析为嵌套表 `{ bot: { greeting: false } }`，进而报 `plugins.bot must be a boolean`。建议至少在文档中明确推荐 ID 字符集（如 `[A-Za-z0-9_-]`）或加引号说明。

---

### I-09：`packages/half` 单元测试覆盖盲点

**现状**
- 虽然部分路径被 `apps/example` 的子进程集成测试间接覆盖，但 `packages/half/test/application.test.ts` 本身尚未直接覆盖：
  - [config.ts](../../../packages/half/src/config.ts)：`defineConfig` 非法路径（L39）、`loadToml` 正常/非法 TOML 与 `CONFIG_FILE`（L49–55）、非表顶层配置（L65）、`snapshot()` 拒绝非普通对象/函数（L107）、重复配置路径（L119）；
  - [plugins.ts](../../../packages/half/src/plugins.ts)：损坏的 `manifest.json`（L41–42）、通过 `directorySource` 实际加载启用插件的 `config.ts` / `plugin.ts`（L50–51）、非法插件 ID（L71）、与 `half:runtime`/`half:supervisor` 保留 ID 冲突（L74）、非法 `config.ts`/`plugin.ts` 默认导出（L98–100、L112–114）。

**建议**
- 待上述行为细节讨论收口后，在 `packages/half/test/` 中补齐这些边界分支的直接单元测试。

---

## 4. 架构与设计议题

### A-01：Supervisor 的模型与边界（对应 [supervisor.md](../../proposal/supervisor.md)）

对照 `uni` 当前 `apps/uni/src/application.ts` 的停机链路（`worker.stopAdmission` → `agent.stopAdmission` → `platforms.stopIngress` → 排空 `agent` / `workers` / `mediaReader` → 关闭 `platforms` 连接 → 关闭 `imageStorage` / `audioStorage` / `db`），有四个关键问题需要定调：

1. **资源托管 vs 后台任务**：
   - 连接型资源（如 Platform、HTTP Server）需要「异步启动至就绪 + 两段停机（先停入口 `cancel`/`stopIngress`，再等在途完成并 `stop`）」；
   - 长期循环任务（如 Worker、消费循环）是「启动即后台运行，直到收到取消信号退出并在 `finally` 清理」。
   - 两者是否需要分开建模（例如 `add` + `spawn`），还是统一抽象但显式区分「是否阻塞启动就绪」？
2. **启动失败的隔离边界**：
   - 单个动态平台在启动时因网络问题失败，是阻断整个 `host.start()` 导致进程退出，还是由 Supervisor 捕获记录、通知业务层决定重试？
3. **动态挂载 / 卸载的异步排空协同**：
   - Zero 的 `host.mount` / `host.unmount` 是同步的，而平台关闭与排空是异步的。卸载后、异步排空完成前，由谁追踪该插件 ID 的排空状态并阻止同 ID 提前重挂？
4. **分层归属**：
   - Supervisor 最终放在 Zero Layer 2（作为纯内存通用原语，类似 `defineKeyedRegistry`）还是留在 Half（与 Host 生命周期及插件热插拔直接耦合）？

---

### A-02：配置机制的四个演进权衡

1. **是否保留全局 `configService`？**
   - 每个插件已有强类型的 `config.service` token，额外暴露聚合了**所有插件已校验配置（含密钥/Token）**的 `configService` 既未被 `apps/example` 使用，也打破了插件间的敏感配置隔离（任意插件可读取其他插件密钥）。是否直接移除，或仅保留脱敏后的观测用途？
2. **Valibot 强绑定 vs Standard Schema**
   - 按 [config.md](../../proposal/config.md#L53-L59)，后续优先考虑本地可视化配置编辑器，需要从 Schema 反射字段说明、默认值、校验约束和敏感字段标记。
   - Standard Schema v1 仅覆盖 `validate` 不支持结构反射；若确定走 Schema 驱动表单，直接以 Valibot（配合 `metadata` / JSON Schema 转换）作为官方选型是务实的，仅需讨论 `valibot` 放在 `dependencies` 还是 `peerDependencies`。
3. **默认全部启用 vs 可选插件（opt-in）**
   - 目前 `plugins/` 下所有插件默认启用。迁入 `uni` 后（多平台、多模型、多工具插件，多数有必填密钥），默认全开会导致每次新增可选插件都破坏存量 `config.toml`。
   - 是否需要支持插件声明「默认关闭」（例如在 `manifest.json` 中支持 `enabled: false` / `enabledByDefault: false`），或者支持按需启用的白名单模式？
4. **运行期动态启用「启动时未启用插件」的配置通道**
   - 当前把各插件 `config.service` 静态注册在 `half:runtime` 中，但 Zero 服务表在 `boot()` 后即冻结——运行期若动态挂载一个启动时未启用的新插件，无法再为其注册新的 `half:config:<path>` 服务。
   - 需要明确：近期是否只考虑「重启生效 + 仅对已启用插件做重挂」，还是需要预留动态读取/校验新插件配置的统一服务接口（如 `ConfigStore`）？

---

### A-03：Logger 的初始化时机与子 Logger 能力

对照 `uni` 现有的日志系统（`apps/uni/src/main.ts`、`apps/uni/src/core/logger/logger.ts`）：
1. **配置依赖的鸡生蛋问题**：
   - `uni` 的日志级别和日志文件路径（`${dataDir}/logs/app.log`）来自 `config.toml` 的 `[logging]` 段和运行环境 `dataDir`。
   - 目前 `createHalfApp({ logger })` 要求在 `bootstrap` 之前传入已实例化好的 `Logger`，导致基于配置初始化文件日志时，应用要么先自行读一遍配置，要么自己写一层支持后期热切换的代理 Logger。
   - 可选方案：保持现状由应用自建可重配代理 Logger；或允许 `logger` 传工厂 / 允许早阶段基于配置初始化日志。
2. **组件 / 插件级标识**：
   - `Logger` 接口目前只有扁平的 `debug/info/warn/error`，没有 `child(name)` 或类似约定；迁入 `uni` 时各插件与组件如何保持 `[Component]` 风格日志需要定调（留在 `uni` 自己的封装层，还是纳入 Half 的 `Logger` 接口）。

---

### A-04：`Application` 的边界与可观测性

目前 `createHalfApp()` 只暴露 `{ run(), requestStop() }`，将 Zero `Host` 完全封装在 `run()` 内部：
1. **Zero 生命周期事件未接入**：
   - Zero Layer 1 提供了完整的 `onEvent`（`boot:plan`、`boot:unit`、`start:unit`、`stop:unit`、`mount`/`unmount`、`phase:change` 等）与 `inspect()`。
   - Half 目前未把这些事件桥接到 `logger.debug` / `logger.info`（排查启动卡顿或停机挂在哪个单元时很关键），也未对外部或插件暴露只读的 `inspect()` 快照（例如实现 `/plugins` 或健康检查命令）。
2. **黑盒 `run()` 对集成测试与嵌入场景的限制**：
   - 在 [application.test.ts](../../../packages/half/test/application.test.ts) 中，测试为了正常退出，普遍需要在插件或 `configLoader` 里手动 `setImmediate(requestStop)`。
   - 若未来支持集成测试（启动后调服务断言再停机）以及运行期动态 `mount`/`unmount`，需要明确这些控制能力是暴露在 `Application` 上（如拆分 `start()` / `stop()` / `inspect()` + 保留 `run()`），还是通过 Half 内置服务暴露给插件内部。

---

### A-05：`manifest.json` 定位与未知配置段校验

目前「目录名」「`manifest.json` 的 `id`」「`defineConfig(path)` 的 `path`」三者完全解耦：
- 在 `config.toml` 中拼错插件名（`[plugins]` 下）会收到 `Ignoring unknown plugin` 警告；
- 但拼错配置段名（如把 `[counter]` 写成 `[coutner]`）会被**静默忽略**并默默套用默认值，线上极易踩坑。
- 同时，已禁用插件留在 `config.toml` 里的配置段又不应该误报为拼写错误（`apps/example` 已明确要求保留这一体验）。
- 需要讨论：`manifest.json` 未来是否保持极简（仅 `{ "id" }`），还是逐步承载静态元数据（如 `enabledByDefault`、`description`、`version`、甚至声明关联的配置根路径以便在不加载 `config.ts` 的前提下识别归属并警告未知配置段）？
