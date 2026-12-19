# `@escyezi/zero` Host 原生应用生命周期（`onStart` / `onStop` / `host.start()`）实施计划

状态：待确认实施  
日期：2026-12-18  
适用范围：`packages/zero/src/layer0/`、`packages/zero/src/layer1/`、`packages/zero/test/` 及相关契约文档  
决策来源：经 [方案 A](./../zero-layer2/lifecycle-option-a-host.md) 与 [方案 B](./../zero-layer2/lifecycle-option-b-app.md) 对比评审，确认采用 **精简版方案 A**：将 `onStart` / `onStop` 原生并入 Layer 0 `BootContext` 与 Layer 1 `Host`，并明晰 `onStop` 与 `onDispose` 的边界，取消原 Layer 2 候选池中的 `src/layer2/lifecycle/`。

---

## 1. 目标与核心架构模型

在 `@escyezi/zero` 中，由于动态插件（`mount` / `unmount`）严格位于静态服务创建之后、外部流量开闸之前，宿主的完整生命周期天然构成**三层严格对称嵌套**：

```text
[1. boot: create / execute（建静态底层资源 & 注册静态能力） ]  ← 外层开
  [2. mount: 动态插件同步挂载（挂命令/工具/中间件/监听者）   ]  ← 中层开
    [3. host.start(): 静态 onStart（开外部入口 / 后台循环） ]  ← 内层开
            ════════════ RUNNING ════════════
    [3'. shutdown Stage 1: 静态 onStop（关入口 / 排空在途） ]  ← 内层关
  [2'. shutdown Stage 2: 动态插件同步 LIFO 卸载             ]  ← 中层关
[1'. shutdown Stage 3: 静态 onDispose（销毁底层资源与能力） ]  ← 外层关
```

核心设计原则：
1. **零新增运行时导出符号**：Layer 0 维持 `["defineDynamicPlugin", "defineService", "defineStaticPlugin"]`，Layer 1 维持 `["ZeroError", "createHost"]`，严格保持零外部依赖与 Sheriff 分层门禁。
2. **静态/动态边界不变**：`DisposeScope` 与 `MountContext` **零改动**；只有静态 `BootContext` 拥有异步 `onStart` / `onStop`，从类型系统上杜绝动态插件注册异步排空钩子。
3. **轻量场景向后友好**：不注册 `onStart` / `onStop` 的轻量宿主（CLI、单元测试、纯库宿主）仍可跳过 `host.start()`，直接在 `"booted"` 态完成 `mount` / `use` / `shutdown`。
4. **严格区分 `onStop` 与 `onDispose`**：通过清晰的 JSDoc、契约文档对照表与反例说明，避免实现方混淆两者职责。

---

## 2. `onStart` / `onStop` / `onDispose` 边界定义与防误用规范（重点）

### 2.1 一眼区分对照表（同步写入 `layer0/README.md` 与 `layer1/README.md`）

| 维度 | `ctx.onStart(hook)` | `ctx.onStop(hook)` | `ctx.onDispose(hook)` |
| --- | --- | --- | --- |
| **所属层级** | 内层开（运行期开闸） | 内层关（运行期停入口与排空） | 外层关（静态资源与能力销毁） |
| **触发条件** | 调用 `host.start()` | `host.shutdown()` 或 `host.start()` 失败回滚（**仅当已进入 `host.start()`**） | `host.shutdown()` 或 `host.boot()` 失败回滚（**无论是否调用过 `start()`**） |
| **执行顺序** | 正拓扑序 + 单元内 FIFO | 逆拓扑序 + 单元内 LIFO | 逆拓扑序 + 单元内 LIFO |
| **相对动态插件位置** | 动态插件初始 `mountAll` **之后** | 动态插件 `unmount` **之前**（动态命令/工具/中间件/监听者**仍存活**） | 动态插件 `unmount` **之后**（动态插件已全部卸载） |
| **相对底层静态资源** | 静态服务均已冻结就绪 | 底层静态资源（DB/存储/连接池）**仍存活** | 按逆拓扑依次关闭底层静态资源 |
| **参数签名** | `(signal: AbortSignal) => void \| Promise<void>` | `(signal: AbortSignal) => void \| Promise<void>` | `() => void \| Promise<void>`（兼容 `DisposeScope`） |
| **典型用途** | 开启 HTTP/WS/Bot 监听、启动定时/轮询 Worker、建立需要依赖全员就绪的运行态连接 | 停止接收新请求/新任务、排空在途请求与会话、停止后台 Worker 与出站连接 | 关闭数据库连接池/文件句柄/本地存储、以及 `ScopedMap`/`Pipeline`/`EventBus` 通过 `DisposeScope` 挂入的静态能力反注册 |

### 2.2 常见误用反例（写入文档与注释指引）

1. **误用 1：把 HTTP 关停 / 在途请求排空写进 `onDispose`**
   - **后果**：`onDispose` 运行时，所有动态插件（路由/鉴权中间件/工具/事件监听）已经被同步卸载，在途请求会直接打穿到空注册表/空管道。
   - **正解**：凡涉及停止外部入口、或排空过程中仍需使用动态能力/静态资源的逻辑，一律放 `onStop`。
2. **误用 2：把 DB 连接池关闭 / `boot` 阶段申请的底层资源清理写进 `onStop`**
   - **后果**：
     - 若 `host.boot()` 中途失败回滚，或在 `"booted"` 态未调用 `start()` 就 `shutdown()`，`onStop` **不会执行**，导致连接/文件句柄泄漏；
     - 若动态插件在卸载阶段（或依赖该 DB 的下游在 `onStop` 阶段）还需要访问资源，提前关闭也不符合外层约束。
   - **正解**：凡在 `create()` / `execute()` 期间创建、必须随 `boot` 回滚或最终销毁的底层资源，一律放 `onDispose`。
3. **误用 3：在 `create()` 中直接开启外部入站流量（而不是放进 `onStart`）**
   - **后果**：`boot()` 期间动态插件和同级 `boot.run` 尚未就位，流量会提前打入未装配完成的系统。
   - **正解**：`create()` 只负责构造服务对象与准备底层资源，开闸动作放 `onStart`，对称关停放 `onStop`。
4. **误用 4：需要“先停入站、再排空业务、最后关出站”时揉在同一个 Boot Unit 里**
   - **正解**：利用静态依赖图在同一静态插件内拆成两个独立节点——`boot.provide(platformClient)`（上游出站）与 `boot.run("platform-ingress", { deps: { platform, agent } })`（下游入站），只靠 `onStart` / `onStop` 即可由拓扑序自动保证“最后开入站、最先关入站、最后关出站”。

### 2.3 Layer 0 `BootContext` 精确 JSDoc 草案（`packages/zero/src/layer0/context.ts`）

```ts
/**
 * Async or sync runtime lifecycle callback registered via `BootContext.onStart` or `BootContext.onStop`.
 * Receives an `AbortSignal` that aborts when startup is cancelled/interrupted by `host.shutdown()`
 * or when a caller supplies a cancellation/timeout signal to `host.start({ signal })` / `host.shutdown({ signal })`.
 */
export type LifecycleHook = (signal: AbortSignal) => void | Promise<void>;

/**
 * Execution-scoped handle passed to static `provide` (`create`) and `run` (`execute`) callbacks.
 * Static dependencies are declared upfront via `deps` / `optDeps` and exposed as frozen readonly
 * snapshots on `ctx.deps` and `ctx.optDeps`.
 *
 * Host lifecycle forms three nested layers:
 * 1. Outer (`boot` <-> `onDispose`): static resource creation/teardown & `DisposeScope` registrations.
 * 2. Middle (`mount` <-> dynamic `onDispose`): synchronous dynamic plugin hot-plugging.
 * 3. Inner (`onStart` <-> `onStop`): active runtime activation (ingress/workers) & graceful draining.
 *
 * All hook registration methods (`onStart`, `onStop`, `onDispose`) are revoked once the owning
 * `create` / `execute` callback settles.
 */
export interface BootContext<
  TDeps = EmptyDeps,
  TOptDeps = EmptyDeps,
> extends DisposeScope {
  /** Resolved required static services declared via `deps` (frozen). */
  readonly deps: TDeps;

  /** Resolved optional static services declared via `optDeps` (`undefined` if not provided; frozen). */
  readonly optDeps: TOptDeps;

  /**
   * Registers an activation callback executed during `host.start()`, **after** static `boot()`
   * and initial dynamic plugin `mountAll()` have completed.
   *
   * Runs sequentially in static topological order across boot units and FIFO order within each unit.
   *
   * Use `onStart` for opening external ingress (HTTP/WebSocket/bot listeners), starting background
   * schedulers/workers, or activating runtime loops that require dynamic plugins to be mounted first.
   * Pair active runtime shutdown with `onStop` (not `onDispose`).
   *
   * @throws {Error} When `ctx` has been revoked or `hook` is not a function.
   */
  onStart(hook: LifecycleHook): void;

  /**
   * Registers a graceful stop/drain callback executed during `host.shutdown()` (or `host.start()`
   * failure rollback), **only if `host.start()` was entered** for this unit.
   *
   * Runs sequentially in strict reverse topological order across entered boot units and LIFO order
   * within each unit — **before** dynamic plugins unmount and **before** static `onDispose` runs.
   *
   * Use `onStop` to close ingress, stop producing new work, and drain in-flight requests/tasks while
   * dynamic plugins (commands, tools, pipelines, event listeners) and foundational static resources
   * (databases, stores) are still alive.
   *
   * **Difference from `onDispose`**:
   * - `onStop` runs **before** dynamic plugin unmount and does **not** run on `boot()` failure rollback
   *   or when `host.shutdown()` is called from `"booted"` without `host.start()`.
   * - Do **not** release foundational resources created in `create()`/`execute()` (such as DB pools
   *   or file handles) in `onStop`; release those in `onDispose` instead to avoid leaks when `boot()`
   *   rolls back or `start()` is never called.
   *
   * @throws {Error} When `ctx` has been revoked or `hook` is not a function.
   */
  onStop(hook: LifecycleHook): void;

  /**
   * Registers a static resource teardown callback executed on failed `boot()` rollback or during
   * the **final stage** of `host.shutdown()`, **after** all `onStop` hooks complete and all dynamic
   * plugins have been unmounted.
   *
   * Runs sequentially in strict reverse topological order across boot units and LIFO order within
   * each unit, ensuring downstream resources dispose before upstream dependencies.
   *
   * Use `onDispose` for releasing foundational resources opened during `create()`/`execute()`
   * (database pools, storage engines, file handles) and for `DisposeScope`-based static registrations
   * (`ScopedMap`, `ScopedList`, `Pipeline`, `EventBus`).
   *
   * **Difference from `onStop`**:
   * - `onDispose` runs **after** dynamic plugins are already unmounted, and **always** runs on
   *   `boot()` rollback or `shutdown()` from `"booted"` even if `host.start()` was never called.
   * - Do **not** put active ingress shutdown or in-flight request draining that depends on dynamic
   *   plugins in `onDispose`; use `onStop` instead.
   *
   * @throws {Error} When `ctx` has been revoked or `hook` is not a function.
   */
  onDispose(hook: () => void | Promise<void>): void;
}
```

---

## 3. Layer 1 状态机、API 与异常契约

### 3.1 `HostPhase`（7 态单调状态机）

```ts
export type HostPhase =
  | "created"
  | "booting"
  | "booted"
  | "starting"
  | "running"
  | "shutting_down"
  | "stopped";
```

```mermaid
stateDiagram-v2
    [*] --> created
    created --> booting : boot()
    created --> stopped : shutdown()
    booting --> booted : 静态装配成功，绑定表冻结
    booting --> stopped : 静态装配失败并完成回滚
    booted --> starting : start()
    booted --> shutting_down : shutdown()（跳过 onStop，执行动态卸载 + 静态 onDispose）
    starting --> running : 全部 onStart 完成
    starting --> shutting_down : onStart 失败 / 外部 signal 中止 / shutdown() 中断
    running --> shutting_down : shutdown()（完整 3 段停机：onStop -> 动态卸载 -> onDispose）
    shutting_down --> stopped : 停机与清理完成
    stopped --> [*]
```

### 3.2 方法可用性矩阵（9 态 × 11 方法）

| 方法 \ 当前态 | `created` | `booting` | `booted`（空闲） | `booted`（同步插件回调中） | `starting` | `running`（空闲） | `running`（同步插件回调中） | `shutting_down` | `stopped` |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `phase()` / `inspect()` / `mountedPlugins()` | 允许 | 允许 | 允许 | 允许 | 允许 | 允许 | 允许 | 允许 | 允许 |
| `boot()` | 执行 | 拒 `INVALID_PHASE` | 拒 `INVALID_PHASE` | 拒 `INVALID_PHASE` | 拒 `INVALID_PHASE` | 拒 `INVALID_PHASE` | 拒 `INVALID_PHASE` | 拒 `INVALID_PHASE` | 拒 `INVALID_PHASE` |
| `start()` | 拒 `INVALID_PHASE` | 拒 `INVALID_PHASE` | **执行** | 拒 `REENTRANT_OPERATION` | 拒 `INVALID_PHASE` | 拒 `INVALID_PHASE` | 拒 `INVALID_PHASE` | 拒 `INVALID_PHASE` | 拒 `INVALID_PHASE` |
| `mount` / `mountAll` / `unmount` | 抛 `INVALID_PHASE` | 抛 `INVALID_PHASE` | **允许** | 抛 `REENTRANT_OPERATION` | 抛 `INVALID_PHASE` | **允许** | 抛 `REENTRANT_OPERATION` | 抛 `INVALID_PHASE` | 抛 `INVALID_PHASE` |
| `use` / `tryUse` | 抛 `INVALID_PHASE` | 抛 `INVALID_PHASE` | **允许** | **允许** | **允许** | **允许** | **允许** | 抛 `INVALID_PHASE` | 抛 `INVALID_PHASE` |
| `shutdown()` | 转 `stopped` | 拒 `INVALID_PHASE` | **2 段停机** | 拒 `REENTRANT_OPERATION` | **中止启动并 3 段停机** | **3 段停机** | 拒 `REENTRANT_OPERATION` | 复用在途 Promise | 幂等 resolve |

> - 观察者回调（`onEvent` / `onEventError`）中规则不变：仅允许 `phase()` / `mountedPlugins()` / `inspect()`，其余全部以 `REENTRANT_OPERATION` 拒绝。
> - `boot()`、`start()`、`shutdown()` 全部遵循**纯 Promise 拒绝契约**（绝不同步 throw）。

### 3.3 `Host.start(options?)` 与 `Host.shutdown(options?)` 契约

```ts
export interface HostStartOptions {
  /** Optional cancellation/timeout signal merged into the `AbortSignal` passed to `onStart(signal)`. */
  readonly signal?: AbortSignal;
}

export interface HostShutdownOptions {
  /** Optional cancellation/timeout signal passed to `onStop(signal)`. */
  readonly signal?: AbortSignal;
}
```

#### 参数校验（零副作用前置校验）
- `options === undefined` → 合法；
- `options` 须为非 `null` 非数组对象（单次读取 `options.signal` 防 getter 漂移）；
- `signal !== undefined` 时须满足 `signal instanceof AbortSignal`；
- 校验顺序：**`observerDepth` 检查 → 阶段/重入检查 → `options` 校验（零副作用，失败不改变当前 `HostPhase`）**；非法 `options` 均以 rejected `ZeroError("INVALID_ARGUMENT")` 返回。
- `shutdown(options)` 在 `"shutting_down"` 阶段收到非法 `options` 时先拒 `INVALID_ARGUMENT`；若 `options` 合法则复用已有 `inFlightShutdown`（不替换正在进行中的停机 `signal`）。

#### 启动执行、被动排空单元与回滚语义
1. **拓扑推进与 `entered` 标记**：
   - `StaticRuntime` 仅对注册了 `onStart` 或 `onStop` 的静态单元保留轻量生命周期条目（`{ target: StaticUnitIdentity, startHooks, stopHooks }`，不保留 `BootUnit` 闭包或依赖令牌）；
   - `start()` 按上述轻量条目的拓扑序 `0 .. K-1` 依次遍历；
   - 进入每个条目之前先检查中断/中止状态；一旦进入，若该条目注册了 `stopHooks` 则推入 `enteredStopEntries`（**即使该条目 `startHooks.length === 0`**，如仅注册了 `onStop` 的被动排空服务 `Agent` / `MediaReader`）；
   - 该条目内 `startHooks` 按 FIFO 顺序 `0 .. M-1` 串行 `await hook(startSignal)`；每步之间均检查是否已被 `shutdown()` 请求中断或 `startSignal.aborted`；
   - `start()` 正常完成后立即释放 `startHooks` 列表，运行期仅保留 `enteredStopEntries` 与 `disposeEntries`。
2. **`start()` 正常完成**：
   - 全部单元执行完毕且未收到 `shutdown()` 中断 → 切至 `"running"`，发射 `start:end { ok: true }`，resolve。
3. **`start()` 失败（某 `onStart` 抛错，或外部 `options.signal` 中止，含调用时已处于 aborted 态）且未被 `host.shutdown()` 抢占**：
   - 切至 `"shutting_down"` 并建立共享 `inFlightShutdown`（若回滚期间外部并发调用 `host.shutdown()`，自然共享同一次停机完成，不报 `INVALID_PHASE`）；
   - 发射 `start:rollback:start`；
   - 依次 best-effort 执行 **3 段完整清理**：
     - **Stage 1（`onStop`）**：对所有已 `enteredStart` 的单元（含当前失败单元，逆拓扑 + 单元内 LIFO）执行 `onStop(defaultSignal)`；
     - **Stage 2（动态卸载）**：逆序同步卸载全部已挂载动态插件；
     - **Stage 3（静态销毁）**：逆拓扑 + 单元内 LIFO 执行全部静态 `onDispose`；
   - 发射 `start:rollback:end`，清理状态，切至 `"stopped"`，发射 `start:end { ok: false, error }`；
   - `start()` 的 Promise 结算规则与 `boot()` 一致：
     - 清理无错 → 原样透传主错误（若因外部 `options.signal` 中止，则构造 `ZeroError("START_ABORTED", ..., { cause: signal.reason })`）；
     - 清理有错 → 抛 `ZeroError("ROLLBACK_FAILED", ..., { cause: primaryError, details: { operation: "start()", failures } })`；
   - 若期间有外部并发 `host.shutdown()` 挂入 `inFlightShutdown`，该 `shutdown()` Promise 仅反映清理结果（清理 0 错 resolve，清理有错 reject `ZeroError("DISPOSE_FAILED")`）。
4. **`starting` 期间被 `host.shutdown({ signal: stopSignal })` 中断（慢启动遇 SIGTERM）**：
   - 同步建立 `inFlightShutdown`，切至 `"shutting_down"`，记录 `stopSignal`，并触发内部 `startAbortController.abort(startAbortedError)`；
   - 等待当前在途的单个 `onStart` 钩子 settle（不丢弃在途资源初始化，捕获其抛错避免 `unhandledRejection`），跳过所有剩余未执行钩子与单元；
   - 发射 `shutdown:start { fromPhase: "starting", ... }`，执行完整 **3 段停机**（已 `enteredStart` 单元 `onStop(stopSignal)` → 动态卸载 → 静态 `onDispose`）；
   - 清理状态，切至 `"stopped"`，发射 `shutdown:end`；
   - `start()` Promise 最终以 `ZeroError("START_ABORTED")` reject（若在途 `onStart` 同步/异步抛错则附带 `cause`），`start:end { ok: false, error }` 在收口时发出；
   - `shutdown()` Promise 按 3 段清理结果 resolve 或 reject `ZeroError("DISPOSE_FAILED")`。
5. **外部 `options.signal` 与内部 `AbortController` 桥接**：
   - 手写轻量单次监听桥接（`userSignal.addEventListener("abort", onUserAbort, { once: true })` 并在 `finally` 中 `removeEventListener`），不依赖新特性 `AbortSignal.any`，零监听器泄漏且兼容全运行时。
   - 未传 `options.signal` 时，`onStop` 收到一个全新的未中止 `AbortSignal`（共享常量或单次创建），确保钩子签名始终非空 `AbortSignal`。

### 3.4 错误体系与可观测性更新

1. **`errors.ts`**：
   - `ZeroErrorCode` 新增 1 项：`"START_ABORTED"`（共 15 项）；`ZeroErrorDetailsTable` 为其定义 `{ readonly reason: "shutdown" | "signal" }`；
   - 新增 `StaticStopFailure`（`stage: "stop"`，字段与 `StaticDisposeFailure` 对称：`pluginId`、`unitKind`、`serviceId`/`runName`、`unitLabel`、`hookIndex`、`error`）；
   - `DisposeFailure = StaticStopFailure | DynamicDisposeFailure | StaticDisposeFailure`；
   - `freezeDisposeFailure` 与 `formatDisposeFailure` 支持 `stage === "stop"`（格式化为 `${unitLabel} onStop[${hookIndex}]: ...`）。
2. **`observer.ts`**（遵循 [zero-layer1-simplification/PLAN.md](../zero-layer1-simplification/PLAN.md) 的推拉分工原则：`HostSnapshot` 保持 4 字段已提交稳态投影，仅 `phase` 扩展 `"booted"` / `"starting"`，不引入逐单元状态机或 `ActiveOperationSnapshot`）：
   - `HostEvent` 新增（所有 `unit` 字段统一使用轻量 `StaticUnitIdentity`）：
     - `start:start`（`{ unitCount: number }`）/ `start:end`（`{ ok: true } | { ok: false, error: unknown }`）
     - `static:start:start`（`{ unit: StaticUnitIdentity, hookCount }`）/ `static:start:end`（`{ unit: StaticUnitIdentity, ok: true } | { unit: StaticUnitIdentity, ok: false, error }`）（仅 `startHooks.length > 0` 触发）
     - `start:rollback:start`（`{ primaryError, stopUnitCount, dynamicCount, staticDisposeUnitCount }`）/ `start:rollback:end`（`{ failures }`）
     - `static:stop:start`（`{ unit: StaticUnitIdentity, reason: "rollback" | "shutdown", hookCount }`）/ `static:stop:end`（`{ unit: StaticUnitIdentity, reason, failures }`）（仅 `stopHooks.length > 0` 触发）
   - `shutdown:start` 扩展 `fromPhase: "created" | "booted" | "starting" | "running"` 并补充 `staticStopUnitCount: number`；
   - `boot:unit:end` 补充 `startHookCount: number`、`stopHookCount: number`（与 `disposeHookCount` 对称）。

---

## 4. 源码与文档改造清单

### 4.1 生产源码
| 文件 | 改动摘要 |
| --- | --- |
| `packages/zero/src/layer0/context.ts` | 新增 `LifecycleHook` 类型；`BootContext` 新增 `onStart` / `onStop` 及完整的防误用 JSDoc 区分说明 |
| `packages/zero/src/layer0/index.ts` | 补充导出 `type LifecycleHook` |
| `packages/zero/src/layer1/errors.ts` | 新增 `"START_ABORTED"` 错误码与 `StaticStopFailure`；扩展 `DisposeFailure`、`freezeDisposeFailure`、`formatDisposeFailure` |
| `packages/zero/src/layer1/validate.ts` | 泛化 `assertHookFunction(hook, context, hookName?)` 支持 `onStart` / `onStop` / `onDispose` 精确报错；新增 `validateSignalOptions(options, context)` |
| `packages/zero/src/layer1/scope.ts` | `createBootUnitScope` 收集 `startHooks` / `stopHooks` / `disposeHooks` 并在 settle 时统一撤销；新增 `runAsyncStopHooks` |
| `packages/zero/src/layer1/phase.ts` | `HostPhase` 扩至 7 态；`runBoot` 成功落 `"booted"`；放宽 `runSyncMutation`（`booted \| running`）与 `runSyncRead`（`booted \| starting \| running`）；新增 `runStart` 与 `starting` 态可中断的 `runShutdown` 统一协调逻辑 |
| `packages/zero/src/layer1/static_runtime.ts` | `StaticRuntime` 仅对含 `onStart`/`onStop` 的单元维护轻量 `{ target: StaticUnitIdentity, hooks }` 列表，新增 `start(signal, shouldAbort)`、`stop(signal, reason)`、`stoppableUnitCount()`（`start` 后即释放 `startHooks`），保持 `dispose()` 职责单一且零 `BootUnit` 闭包滞留 |
| `packages/zero/src/layer1/observer.ts` | 扩展 `HostEvent`（`start:*` / `static:start:*` / `start:rollback:*` / `static:stop:*`，统一复用 `StaticUnitIdentity`）与 `freezeHostEvent` |
| `packages/zero/src/layer1/host.ts` | `Host` 新增 `start(options?)` 与 `shutdown(options?)`，串接 3 段停机与 `start()` 失败/中断回滚 |
| `packages/zero/src/layer1/index.ts` | 补充导出 `type HostStartOptions`、`type HostShutdownOptions`、`type StaticStopFailure` |

### 4.2 文档更新与清理
| 文件 | 改动摘要 |
| --- | --- |
| `packages/zero/src/layer0/README.md` | 更新三层嵌套生命周期说明、新增 `onStart` vs `onStop` vs `onDispose` 完整对照表与误用反例、替换旧 `LifecycleService` 章节为原生 `ctx.onStart` / `ctx.onStop` 范式 |
| `packages/zero/src/layer1/README.md` | 更新 7 态状态机图、9×11 方法可用性矩阵、3 段停机与 `start()` 中断契约、更新 15 错误码与 `HostEvent` 列表（补充 `onStart`/`onStop` 内禁止 `await host.shutdown()` 死锁警示） |
| `doc/plan/zero-layer2/README.md` | 将 `src/layer2/lifecycle/` 从 Layer 2 候选池移除并注明已沉淀进 Layer 0/1 `Host` 原生能力 |
| `doc/plan/zero-layer2/lifecycle-option-a-host.md`、`lifecycle-option-b-app.md` | 实施落地后移除这两份过程对比草案，保留本正式计划文档 |

---

## 5. 测试与验证升级清单

### 5.1 单元测试与边界测试
- **`test/layer0/layer0_test.ts`**：
  - 补充 `BootContext.onStart` / `onStop` / `LifecycleHook` 类型契约断言；确认 `DisposeScope` 与 `MountContext` 不含 `onStart` / `onStop`。
- **`test/layer1/host_start_test.ts`（新增）**：
  - `onStart` 正拓扑 + 单元内 FIFO、`onStop` 逆拓扑 + 单元内 LIFO、动态插件位于 `onStart` 前与 `onStop` 后的完整三层嵌套顺序验证；
  - 被动排空单元（无 `onStart`、仅有 `onStop`）在正常停机与中途失败回滚中的精确行为；
  - `booted` 态直接 `shutdown()` 跳过 `onStop`；`boot()` 失败回滚不触发 `onStop`；
  - `start()` 失败（同步抛错 / 异步 reject / 外部 `options.signal` 已中止或中途 abort）触发已进入单元 `onStop` → 动态卸载 → 静态 `onDispose` → `"stopped"`，含主错误透传与 `ROLLBACK_FAILED` 聚合；
  - `starting` 期间并发 `host.shutdown({ signal })` 中断在途 `onStart`、跳过后续单元、完成 3 段停机，且 `start()` 报 `START_ABORTED`、`shutdown()` 正常 settle / 报 `DISPOSE_FAILED`；
  - `start()` 失败回滚中并发 `host.shutdown()` 复用在途停机 Promise；
  - `start(invalidOptions)` / `shutdown(invalidOptions)` 零副作用拒绝 `INVALID_ARGUMENT`；
  - `onStart` / `onStop` 非函数入参报 `INVALID_ARGUMENT`、撤销后调用报 `CONTEXT_REVOKED`、重复注册不去重；
  - `onStop` 失败不阻断后续 `onStop`、动态卸载与静态 `onDispose`，统一聚合至 `DISPOSE_FAILED`（含 `stage: "stop"` 归属信息）；
  - 与 Layer 2 `ScopedMap` / `Pipeline` / `EventBus` 端到端联调：验证 `onStop` 排空期间动态插件与静态 `DisposeScope` 能力均 100% 存活，排空结束后才卸载与清空。
- **既有 Layer 1 单元测试同步更新**：
  - `phase_test.ts`、`scope_test.ts`、`static_runtime_test.ts`、`errors_test.ts`、`validate_test.ts`、`host_boot_test.ts`、`host_dynamic_test.ts`、`host_shutdown_test.ts`、`inspect_test.ts`、`observer_test.ts`（适配 `boot()` 后为 `"booted"` 与新增 `start()` / 7 态矩阵 / 阶段投影 / 事件）。
- **`test/boundary/zero_dependencies_test.ts`**：
  - 验证零外部依赖与零新增运行时导出符号保持全绿。

### 5.2 形式化/专项验证套件同步升级
- **`test/verification/state_machine/`**（`oracle.ts`、`runner.ts`、`state_machine_test.ts`）：将 `start()` 与 `"booted"` / `"starting"` 纳入黑盒状态机参考模型与随机动作序列验证；
- **`test/verification/async_interleaving/async_interleaving_test.ts`**：适配 `"booted"` 并新增 `start()` 与并发 `shutdown()` 交错时序场景；
- **`test/verification/graph/graph_property_test.ts`**：适配 `"booted"` 并验证随机 DAG 下 `onStart` 正拓扑与 `onStop` 逆拓扑顺序不变量；
- **`test/verification/gc/`**（`gc_leak_test.ts`、`cross_runtime_smoke.ts`）：适配 `"booted"` 并验证 `start()`/`shutdown()` 及 `AbortSignal` 桥接后无对象或闭包滞留。

---

## 6. 退出标准（DoD）

1. `bun run lint` 全绿（`fmt --check`、`bun check`、`sheriff verify`、`oxlint --import-plugin -D import/no-cycle --deny-warnings`、`knip-bun --production`）；
2. `bun run test` 全量通过（含所有 Layer 0/1/2、boundary 与 verification 套件）；
3. Layer 0/1 核心文件覆盖率保持高水准（新增分支全覆盖），且严格 `tsc` 探针（`--exactOptionalPropertyTypes --noUncheckedIndexedAccess --noPropertyAccessFromIndexSignature --isolatedDeclarations`）对 `src/index.ts` 0 报错；
4. 复查 `BootContext`、`Host` 与两份 README 中对 `onStart` / `onStop` / `onDispose` 的区分注释与反例清晰无歧义。
