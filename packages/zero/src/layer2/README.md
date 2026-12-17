# `@escyezi/zero` Layer 2 — 零依赖通用组合原语

Layer 2 位于 `@escyezi/zero` 包内，承载构建在 Layer 0 与 Layer 1 公开 API 之上的**零外部依赖、纯内存、领域无关的基础组合原语**，并由包根 `src/index.ts` 统一对外重导出（包外消费方直接从 `@escyezi/zero` 导入即可）。

## 分层与封装约束（由 Sheriff 与 oxlint 强制校验）

1. **严格零外部依赖**：仅允许使用标准 ESNext / Web API 与包内相对路径导入，禁止引入任何第三方包及 `node:*` / `bun:*`。
2. **门面、子模块与内部共享层单向依赖**：
   - 门面 `src/layer2/index.ts`（`layer:2:facade`）仅允许重导出 `src/layer2/<module>/index.ts`（`layer:2:module`），不可直接导入 `layer0` / `layer1` 或 `layer:2:internal`；
   - 内部共享层 `src/layer2/_internal/`（`layer:2:internal`）仅允许依赖 `../../layer0/index.ts`，用于沉淀跨子模块复用的单次读取校验与声明式蓝图胶水，绝不对外暴露到 `@escyezi/zero` 公开 API；
   - 子模块 `src/layer2/<module>/`（`layer:2:module`）允许导入 `../../layer0/index.ts`、`../../layer1/index.ts`、`../_internal/index.ts` 以及同层其他子模块的 `../<module>/index.ts`，禁止深导任何内部私有文件，也禁止反向导入 `src/layer2/index.ts` 或包根 `src/index.ts`；
   - 包内运行时值依赖图（含 Layer 2 子模块间及内部）由 `oxlint --import-plugin -D import/no-cycle` 强制守护严格无环。
3. **禁止反向依赖**：`layer0`（`noDependencies`）与 `layer1`（仅依赖 `layer:0`）绝不允许导入 `layer2`。
4. **子模块封装约定**：在 `src/layer2/` 下新增独立通用工具时，按子目录 + `index.ts`（如 `src/layer2/scoped/index.ts`、`src/layer2/derived/index.ts`）组织，并由 `src/layer2/index.ts` 汇总重导出，由 Sheriff 自动维持模块间封装边界。

---

## 已实现模块

### `derived` — 面向 `Versioned` 的懒派生缓存原语

位于 `src/layer2/derived/`，零内部与外部依赖，提供：

- **`Versioned`**：拉模式版本变更最小契约（`{ readonly version: number }`），`ScopedMap`、`ScopedList`、`AutoKeyedRegistry`、`Pipeline`、`EventBus`、`EventSubscriber`、`DerivedValue` 以及业务自定义 Service 均结构化满足该协议。
- **`createDerived(source, project)` / `createDerived([s1, s2, ...], project)`**：返回冻结的 `DerivedValue<R>`（同时实现 `Versioned`，支持继续级联），提供惰性求值、版本记忆化、多源元组组合、支持返回 `undefined`、异常不污染缓存、过期旧值随 `.version` / 重算释放及重入保护。

### `event_bus` — 多主题类型化事件总线

位于 `src/layer2/event_bus/`，仅依赖 Layer 0 门面、`_internal` 门面与 `scoped` 门面（与 `derived` / `pipeline` 零耦合），提供：

- **底层多主题事件总线**：
  - `createEventBus<Events>(options?)`：基于 `ScopedList` 按事件名分桶的纯异步串行旁路广播总线，支持 `interface` 与 `type` 事件表、静态（`BootContext`）与动态（`MountContext`）双侧 `DisposeScope` 订阅；每次 `emit(event, payload, options?)` 捕获冻结快照按注册序串行调用全部监听者，动态卸载不撕裂在途通知，空事件桶随卸载自动回收；暴露 `listenerCount(event)`、`size` 与 `version`（结构化满足 `Versioned`，可直接接入 `createDerived`）。
  - `EventSubscriber<Events>`：只读订阅与观测视图（含 `on`、`listenerCount`、`size`、`version`，隐藏 `emit`），便于领域静态 Service 内部持有总线发布权而仅对外开放订阅能力。
  - `EventBusError`（错误码 `"LISTENER_FAILED"`，附带 `event`、主异常 `cause` 与冻结 `failures: readonly EventListenerFailure[]`，支持 `error.is(...)` 类型收窄）：单个监听者抛错/reject 绝不阻断其余监听者；未提供 `onError` 时在全部监听者执行完毕后聚合拒绝为 `EventBusError`；提供总线级 `createEventBus({ onError })` 或调用期 `emit(event, payload, { onError })` 时立即按序交由 `onError` 隔离处理（`onError` 自身失败静默隔离，绝不中断后续监听者或发布方），全部执行期参数校验失败同样收敛为 rejected `Promise`。
- **声明式单令牌总线蓝图**：
  - `defineEventBus<Events>(id)`：生成无状态蓝图与唯一 `ServiceDefinition`（`bus.service`），多 `Host` 完全隔离；静态插件通过单参数 `bus.attach(boot)` 挂载默认总线（如需绑定 Host 级默认 `onError`，直接走原生 `boot.provide(bus.service, { deps, create: ... })`），静态订阅方走原生 `boot.run` / `boot.provide` + `deps`，动态订阅方提供一行 `bus.on(ctx, event, listener)` 与 `bus.use(ctx)`。
  - **静态启动发事件时机约定**：与声明式注册表/管道一致，在 Layer 1 拓扑图中，静态 `boot.run` 订阅方不会形成指向业务 Service `boot.provide` 的上游依赖边；业务静态 Service 应在启动完成后的运行期方法内调用 `emit(...)`，不要在 `create()` 期间急切发布并假设同级 `boot.run` 订阅者已就位。

### `pipeline` — 无隐藏缓冲直通串联管道

位于 `src/layer2/pipeline/`，仅依赖 Layer 0 门面、`_internal` 门面与 `scoped` 门面（与 `derived` / `event_bus` 零耦合），提供：

- **底层直通洋葱管道**：
  - `createPipeline<I, O = I>()`：基于 `ScopedList` 的纯异步直通串联管道，每次 `execute(input, terminal)` 捕获冻结快照，按注册序串联中间件并支持改写入参、短路返回、回程包裹输出以及 `AbortSignal` / 流式句柄透传；动态卸载节点不撕裂在途请求；暴露 `size` 与 `version`（结构化满足 `Versioned`，可直接接入 `createDerived`）。
  - `passthrough<T>(value: T): T`：原样透传辅助末端，适用于 `Pipeline<T>` 或 `I extends O` 的直通加工管道（`await pipe.execute(draft, passthrough)`）。
  - `PipelineError`（错误码 `"DUPLICATE_NEXT_CALL" | "STALE_NEXT_CALL"`，附带 `middlewareIndex` 与来自 `DisposeScope.id` 的 `owner`，支持 `error.is(...)` 类型收窄）：严格限制每层 `next(input)` 至多调用一次且结算后禁止迟到调用，全部执行期异常（含非法 `terminal` 导致的 `TypeError`）统一收敛为 rejected `Promise`。
- **声明式单令牌管道蓝图**：
  - `definePipeline<I, O = I>(id)`：生成无状态蓝图与唯一 `ServiceDefinition`（`pipeline.service`），多 `Host` 完全隔离；静态插件通过 `pipeline.attach(boot)` 挂载服务、静态贡献方走原生 `boot.run` / `boot.provide` + `deps`，动态贡献方提供一行 `pipeline.add(ctx, middleware)` 与 `pipeline.use(ctx)`。
  - **静态启动读时机约定**：与声明式注册表一致，在 Layer 1 拓扑图中，静态 `boot.run` 贡献方不会形成指向业务 Service `boot.provide` 的上游依赖边；消费声明式管道的静态 Service 应在启动完成后的运行期方法内调用 `pipeline.execute(...)`，不要在 `create()` 期间急切执行并假设同级 `boot.run` 中间件已全部注册就位。

### `scoped` — 作用域数据结构与声明式单令牌注册表

位于 `src/layer2/scoped/`，仅依赖 Layer 0 门面与 `_internal` 门面（与 `derived` / `pipeline` / `event_bus` 零耦合），提供：

- **底层 `DisposeScope` 容器**：
  - `createScopedMap<K, V>(options?)`：按 `key` 唯一注册的键值容器，保留插入序并暴露 `readonly version`；严格遵守“先校验冲突 → 再挂 `scope.onDispose`（按条目对象引用精准摘除）→ 最后提交状态”的三步安全注册纪律。
  - `createScopedList<V>()`：保序多值容器，允许重复值与同 owner 多次追加，暴露 `readonly version`，卸载时按条目引用精准摘除。
  - `ScopedError`（错误码 `"DUPLICATE_KEY" | "KEY_NOT_FOUND"`，支持 `error.is(...)` 类型收窄）。
- **声明式单令牌注册表**：
  - `defineKeyedRegistry<K, V>(id, options?)`（支持显式 key 与 `keyOf` 自动提 key 两个重载）与 `defineListRegistry<V>(id)`。
  - 生成无状态蓝图与唯一 `ServiceDefinition`（`registry.service`）：静态插件在 `register(boot)` 中通过 `registry.attach(boot)` 一行挂载，业务 Service 直接依赖 `registry.service` 并可按需搭配 `createDerived` 消费；静态贡献方使用原生 `boot.run` / `boot.provide` + `deps`，动态贡献方使用一行 `registry.register(ctx, ...)` / `registry.add(ctx, ...)` 完成挂载与自动清理。
  - **静态启动读时机约定**：在 Layer 1 拓扑图中，静态 `boot.run` 贡献方不会形成指向业务 Service `boot.provide` 的上游依赖边；因此消费声明式注册表的静态 Service 应通过 `createDerived` 或运行期按需读取，不要在 `create()` 期间急切拍快照。
