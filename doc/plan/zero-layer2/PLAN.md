# `@escyezi/zero` Layer 2 总体规划

状态：Step 1、Step 2、Step 3 已完成；其余候选模块待逐项讨论确认  
日期：2026-12-18  
目标包：`packages/zero`（`@escyezi/zero`）

---

## 1. 背景与定位

`@escyezi/zero` 已完成 **Layer 0（契约原语）** 与 **Layer 1（纯内存运行时宿主引擎）**，具备严格的单向依赖与 Sheriff 架构门禁（`layer0` ← `layer1` ← `layer2`）。

在 `@escyezi/zero` 的模型中，框架**不内置**通用扩展点抽象（`ExtensionPoint` / `ManyToken` / `Component`）；所有允许其他插件注册动态能力的入口，都是**普通的静态 Service**（通过接收 `DisposeScope` 的方法管理注册项）。

在架构分工上，基于 `@escyezi/zero` 构建上层应用时采用**纵横分离**的组合模型：
- **横向按需能力（查询、存储、工具表、模型路由表、平台表）**：通过静态 Service 与基于 `DisposeScope` 的声明式注册表（`KeyedRegistry` / `ListRegistry`）承载，保留常规调用栈、强类型返回值与 `AbortSignal`；
- **纵向数据流转与加工（入站处理、回复准备、拦截过滤、旁路通知）**：通过基于 `ScopedList` 的零依赖静态直通管道（`Pipeline`）与事件广播承载，使业务插件退化为可独立热插拔的处理节点（卸载插件即摘除节点，数据自动透传，零级联重启）。

**Layer 2 的目标**：在保持严格**纯内存、零外部依赖、领域无关、零隐式策略假设**的前提下，把构建在 Layer 0 / Layer 1 之上的基础组合原语沉淀进 `packages/zero/src/layer2/`，由包根 `src/index.ts` 统一重导出，让业务 Service 与插件作者无需反复手写 `DisposeScope` 安全清理、注册表装配与派生缓存刷新等样板代码。

---

## 2. 硬性边界与分层约束

所有 Layer 2 模块必须严格遵守以下约束（由 `sheriff verify` 与 `test/boundary/zero_dependencies_test.ts` 强制守护）：

1. **严格零外部依赖**：
   - `packages/zero/package.json` 维持 `dependencies` / `peerDependencies` / `optionalDependencies` 全空；
   - `src/layer2/**` 仅允许使用标准 ESNext / Web API（遵循 `tsconfig.json` 的 `lib: ["ESNext", "WebWorker"]` 与 `types: []`），禁止引入任何第三方包及 `node:*` / `bun:*`。
2. **仅消费下层公开门面**：
   - Layer 2 子模块只能从 `../../layer0/index.ts`、`../../layer1/index.ts`、`../_internal/index.ts` 以及同层其他子模块的 `../<module>/index.ts` 导入，严禁深导内部文件；`_internal` 仅允许依赖 `../../layer0/index.ts` 且禁止通过 `src/layer2/index.ts` 对外重导出；
   - 严禁反向导入包根 `src/index.ts`。
3. **不反向污染 Layer 0 / Layer 1**：
   - `layer0`（`noDependencies`）与 `layer1`（仅依赖 `layer:0`）绝不依赖 `layer2`；
   - 不向 Layer 1 的 `ZeroErrorCode` 追加 Layer 2 专属错误码。
4. **不在 Layer 2 承载运行时/IO 或具体业务策略**：
   - 文件扫描、ESM 动态加载、TOML 解析、第三方 Schema 库、文件日志轮转、SQLite、`SIGINT`/`SIGTERM` 进程信号均属于更上层运行时宿主设施，不进入 `@escyezi/zero`；
   - 带特定业务偏好的能力（例如排序权重规则、多实现路由选择策略、按条自定义 `WeakMap` 编译缓存等）留给具体静态 Service 基于 `createDerived` 或局部缓存按需组合，不固化进 Layer 2。

---

## 3. Layer 2 统一设计契约

1. **API 形态：无状态声明蓝图 + 纯内存工厂，多 `Host` 完全隔离**
   - 底层容器延续 Layer 1 `createHost(): Host` 风格，以工厂函数返回封闭接口实例（`createScopedMap` / `createScopedList`）；
   - 声明式注册表（`defineKeyedRegistry` / `defineListRegistry`）、声明式管道（`definePipeline`）与声明式事件总线（`defineEventBus`）仅生成无状态蓝图与单个 `ServiceDefinition` 令牌，真实实例在 `attach(boot)` 时按 `Host` 独立创建，绝不持有模块级全局可变状态。
2. **单令牌 + 静态原生 `deps`，保持零魔法**
   - 每个声明式注册表/管道只对应 **1 个** `ServiceDefinition`（`*.service`），在 `host.inspect()` 与依赖图中保持单节点整洁，不人为拆成无真实隔离效力的双令牌；
   - 静态插件统一走 Layer 0 原生 `boot.run` / `boot.provide` + `deps`，不叠加额外的静态注册语法糖；动态插件提供基于 `MountContext` 的一行便捷方法（如 `register` / `add` / `use`）。
3. **`DisposeScope` 安全注册纪律**
   - 凡接收 `DisposeScope` 的注册方法，必须严格遵守：**单次读取并校验 `scope` 与参数 → 校验冲突 → 先调用 `onDispose.call(scope, cleanup)`（按条目引用精准删除）→ 最后提交内部状态**；
   - 若 `scope` 已撤销，直接透传 Layer 1 的 `ZeroError("CONTEXT_REVOKED")`，确保内部状态零污染。
4. **错误模型与导出门禁**
   - 参数非法抛标准 `TypeError`；作用域撤销 / 宿主引擎错误透传 Layer 1 的 `ZeroError`；模块语义错误由各子模块按需提供自包含的轻量结构化错误类；
   - 目录固定为 `src/layer2/<module>/index.ts` + 内部实现文件，由 `src/layer2/index.ts` 汇总重导出，并在 `test/boundary/zero_dependencies_test.ts` 中维护公开导出白名单。

---

## 4. 模块路线与当前状态

**Step 1（基础作用域数据结构 + 懒派生缓存 + 声明式单令牌注册表）**、**Step 2（直通串联管道）** 与 **Step 3（多主题类型化事件总线 + 内部共享层 `_internal`）** 均已完成落地与验收；其余模块列为**候选池**，后续逐项讨论边界与必要性。

### 已确认实施

| 阶段 | 子模块路径 | 内容范围 | 状态 | 详细计划 |
| --- | --- | --- | --- | --- |
| **Step 1** | `src/layer2/scoped/` + `src/layer2/derived/` | 2 个底层容器（`createScopedMap` / `createScopedList`）+ 2 个声明式单令牌注册表（`defineKeyedRegistry` / `defineListRegistry`）+ `ScopedError` + 独立面向 `Versioned` 的懒派生原语（`createDerived` / `DerivedValue` / `Versioned`） | **已完成** | [step1-scoped.md](./step1-scoped.md) / [step1-scoped-review.md](./step1-scoped-review.md) / [step1-scoped-review2.md](./step1-scoped-review2.md) / [step1-scoped-review3.md](./step1-scoped-review3.md) |
| **Step 2** | `src/layer2/pipeline/` | 基于 `ScopedList` 的纯异步无隐藏缓冲直通串联管道（`createPipeline` / `definePipeline` / `passthrough` / `PipelineError`）：显式 `next(input)` 至多一次与结算后防迟到调用、调用期传入 `terminal`、快照隔离不撕裂在途请求，并同步补强 `oxlint` 的 `import/no-cycle` 运行时环路门禁 | **已完成** | [step2-pipeline.md](./step2-pipeline.md) / [step2-pipeline-review.md](./step2-pipeline-review.md) |
| **Step 3** | `src/layer2/event_bus/` + `src/layer2/_internal/` | 基于 `ScopedList` 的纯异步串行多主题类型化事件总线（`createEventBus` / `defineEventBus` / `EventBusError` / `EventSubscriber`）：原生支持静态（`BootContext`）与动态（`MountContext`）双侧订阅、快照隔离、聚合抛错与可选 `onError` 故障隔离、零泄漏空桶自动回收；同步抽离 `src/layer2/_internal/`（`layer:2:internal` Sheriff 门禁）供 `scoped`、`pipeline`、`event_bus` 复用 | **已完成** | [step3-event-bus.md](./step3-event-bus.md) / [step3-event-bus-review.md](./step3-event-bus-review.md) |

### 其余候选模块（待讨论确认，暂不预承诺实现）

以下模块仅作方向记录，每项在动工前均需单独评估“是否足够通用、是否该放进 `@escyezi/zero` 还是留在上层”：

> 注：原候选池中的「应用开闸与排空生命周期（`src/layer2/lifecycle/`）」经方案对比评审后已取消独立 Layer 2 模块，直接沉淀为 Layer 0 / Layer 1 `Host` 原生应用生命周期能力（见 [../zero-host-lifecycle/PLAN.md](../zero-host-lifecycle/PLAN.md)）。

| 候选方向 | 预估路径 | 待讨论的核心问题 |
| --- | --- | --- |
| 异步后台任务托管 | `src/layer2/supervisor/` | 动态插件同步 `onDispose` 与异步排空断层的最小解法；是否需要内置周期调度与时钟 seam |
| 动态插件控制面 | `src/layer2/control_plane/` | `hotSwap` 回退策略与故障隔离批量挂载是否适合收敛为通用抽象，还是保留在业务宿主层 |

---

## 5. 每阶段通用退出标准（DoD）

1. **架构与依赖零违规**：`bun run lint` 全绿（含 `bun fmt --check`、`bun check`、`sheriff verify`、`oxlint --import-plugin -D import/no-cycle --deny-warnings`、`knip-bun --production`）。
2. **测试覆盖完备**：补齐 `packages/zero/test/layer2/<module>_test.ts` 并更新边界测试，`bun run test` 全部通过。
3. **契约文档同步**：同步更新 `packages/zero/src/layer2/README.md` 及公开 API 的 JSDoc（含 `@throws`）。
4. **最小表面复核**：复查新增公开导出，确保零冗余抽象、零内部泄漏、零实现耦合测试。
