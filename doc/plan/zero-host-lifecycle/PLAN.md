# `@escyezi/zero` Host 原生应用生命周期（`onStart` / `onStop` / `host.start()`）实施计划

状态：已完成（2026-12-20）  
日期：2026-12-18（修订：2026-12-20，已对齐 Layer 1 状态精简与方案审查结论）  
适用范围：`packages/zero/src/layer0/`、`packages/zero/src/layer1/`、`packages/zero/test/` 及相关契约文档  
决策来源：经方案 A（Host 原生生命周期）与方案 B（Layer 2 独立 App 容器）对比评审，确认采用 **精简版方案 A**（两份过程对比草案已按第 4.2 节在落地后清理）：将 `onStart` / `onStop` 原生并入 Layer 0 `BootContext` 与 Layer 1 `Host`，并明晰 `onStop` 与 `onDispose` 的边界，取消原 Layer 2 候选池中的 `src/layer2/lifecycle/`；同时已完成 [Layer 1 状态收敛与可观测性精简](../zero-layer1-simplification/PLAN.md) 前置去债。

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
   - **补充提示**：若存在多个无依赖关系的同级入站/Worker 节点，`onStop` 按注册逆序串行执行；慢排空节点若排在最后注册，会延后另一节点停入站的时机，必要时应将轻量“停入站”节点放在慢排空节点之后注册（逆序先停）。
5. **误用 5：在 `onStop` 中假设同一单元的 `onStart` 必然已完整成功**
   - **后果**：当该单元自身的 `onStart` 中途抛错或被取消时，其 `onStop` 仍会执行以回滚半启动状态；若 `onStop` 假定句柄已就绪（如 `server!.close()`），将触发二次异常并升级为 `ROLLBACK_FAILED`。
   - **正解**：`onStop` 实现须容忍半启动/未完全初始化状态（例如判空 `server?.close()`）。
6. **误用 6：在运行期请求处理回调内每次动态调用 `host.use(svc)`**
   - **后果**：调用 `host.shutdown()` 后宿主立即进入 `"shutting_down"`，此时 `host.use()` / `host.tryUse()` 立即抛 `INVALID_PHASE`，导致 `onStop` 排空期间的在途请求失败。
   - **正解**：服务引用应在 `boot`（`ctx.deps` / `ctx.optDeps`）或 `mount`（`ctx.use` / `ctx.tryUse`）阶段捕获，这些已捕获的静态与动态能力在 `onStop` 排空期间全程存活。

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
   * (databases, stores) are still alive (capture service references during `boot`/`mount` rather than
   * calling `host.use()` per request, since `host.use()` rejects once `"shutting_down"` begins).
   *
   * Because `onStop` also executes when this unit's own `onStart` fails or is aborted mid-way,
   * hooks should tolerate partially initialized state (e.g. guard handles before closing).
   * An already-aborted `signal` passed to `host.shutdown({ signal })` never skips `onStop`; it only
   * informs the hook to finish immediately without waiting for slow draining.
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
> - 在 `starting` 阶段调用 `host.use()` / `host.tryUse()` 期间（持有 `syncBusy`），若恶意描述符 getter 重入 `host.shutdown()`，同样以 `REENTRANT_OPERATION` 拒绝。
> - 进入 `shutting_down` 后 `host.use()` / `host.tryUse()` 立即关闭（抛 `INVALID_PHASE`），但 `boot`/`mount` 期已捕获的服务与动态插件引用在 Stage 1 `onStop` 期间继续存活。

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
- `signal !== undefined` 时须满足 `signal instanceof AbortSignal`，**并在校验期通过原型访问器 `Object.getOwnPropertyDescriptor(AbortSignal.prototype, "aborted")?.get?.call(signal)`（无原型 getter 时退回 `signal.aborted`）做内部槽品牌校验**（捕获 `TypeError` 等品牌校验失败并转为 `INVALID_ARGUMENT`，防止 `Object.create(AbortSignal.prototype)` 及带自有属性遮蔽 `Object.create(AbortSignal.prototype, { aborted: { value: false } })` 绕过零副作用校验）；桥接监听与读取 `aborted` / `reason` 亦优先通过原型方法/访问器并做好防御性容错；
- 校验顺序与 `syncBusy` 守卫：
  - **`observerDepth` 检查 → 阶段检查（如 `booting` / 非 `booted`） → `syncBusy` 重入检查 → 在 `syncBusy` 守卫下执行 `options` 校验（零副作用，防恶意 `options.signal` getter 在校验中途重入改写 `HostPhase`；若 getter 抛错，以 rejected Promise 原样透传且不改变当前 `HostPhase`）**；非法 `options` 均以 rejected `ZeroError("INVALID_ARGUMENT")` 返回；
  - `runBoot()` 须在 `currentPhase !== "created"` 检查之后、`transitionTo("booting")` 之前增加 `if (syncBusy)` 守卫（保持 `"booted"`/`"running"` 同步回调内调 `boot()` 仍报 `INVALID_PHASE`，同时拦截 `"created"` 态 `shutdown(hostileOptions)` getter 重入 `boot()` 报 `REENTRANT_OPERATION`）；
  - `runShutdown()` 须将 `if (syncBusy)` 置于 `observerDepth` 与 `currentPhase === "booting"` 之后、`"stopped"` / `"created"` / `"shutting_down"` 之前（Stage 2 动态 `onDispose` 仅持有 `dynamic_runtime` 内部 `busy` 而非 `phase` 的 `syncBusy`，因此停机钩子内合法调用 `host.shutdown()` 仍正常复用 `inFlightShutdown`）；
- `shutdown(options)` 在全部非拒绝阶段（**`"created"`、`"booted"`、`"starting"`、`"running"`、`"shutting_down"`、`"stopped"`**）均先完成 `options` 校验（零副作用）：
  - `"created"`：校验通过后再同步切至 `"stopped"`；
  - `"shutting_down"`：校验通过后**再**复用或惰性创建 `inFlightShutdown`（不替换正在进行中的停机 `signal`，且非法参数绝不提前物化 `inFlightShutdown`）；
  - `"stopped"`：校验通过后幂等 resolve；
- `shutdown({ signal })` 即使传入已处于 aborted 态的 `signal`，也**绝不跳过任何 `onStop`、动态卸载或静态 `onDispose` 钩子**，仅将其透传给 `onStop(signal)` 通知立即快速收尾。

#### 启动执行、被动排空单元与回滚语义
1. **拓扑推进、`entered` 标记、所有权移交与监听解绑时机**：
   - `StaticRuntime` 在 `boot()` 中仅对**执行成功**且注册了 `onStart` 或 `onStop` 的静态单元保留轻量生命周期条目 `lifecycleEntries: { target: StaticUnitIdentity, startHooks, stopHooks }[]`（同一单元懒构造并复用单个冻结 `StaticUnitIdentity`，不保留 `BootUnit` 闭包或依赖令牌；`boot()` 失败回滚时由 `clearState()` 同步清空）；
   - `start()` 入口直接 **`const entries = lifecycleEntries.splice(0)` 移交所有权**（与 `disposeEntries.splice(0)` 对称），无论 `start()` 正常完成、抛错还是被中断，退出即自动释放全部 `startHooks` 与未进入的 `stopHooks`；即使 `options.signal` 调用时已处于 aborted 态，仍先经过 `staticRuntime.start(...)`（零条目进入并切入 `"halting"`），确保状态机衔接一致；
   - 按 `entries` 拓扑序 `0 .. K-1` 依次遍历：进入每个条目之前先检查中断/中止状态；一旦进入，若该条目注册了 `stopHooks`（`stopHooks.length > 0`）则推入 `enteredStopEntries`（`{ target, hooks: entry.stopHooks }`，**即使该条目 `startHooks.length === 0`**，如仅注册了 `onStop` 的被动排空服务 `Agent` / `MediaReader`）；`stoppableUnitCount()` 直接等于 `enteredStopEntries.length`；
   - 该条目内 `startHooks` 按 FIFO 顺序 `0 .. M-1` 串行 `await hook(startSignal)`；每个钩子执行前（含 `static:start:start` 观察回调返回后、首个钩子 `i === 0` 执行前）均检查是否已被 `shutdown()` 请求中断或外部 `options.signal` 已中止；
   - **归因快照与监听解绑时机**：`onStart` 失败退出时立即移除 `options.signal` 桥接监听并锁定优先级 1/2/3 主错误归因（防止某 `onStart` 抛出业务错误后、`options.signal` 在回滚中途才超时而误判为 `START_ABORTED`）；正常完成路径则将最终信号检查与桥接解绑推迟到切至 `"running"` 的同一同步步骤内完成，离开 `start()` 后释放 `Host` / `PhaseController` 对 `options`、内部 `AbortController` 及中断回调的全部引用，确保 `"running"` 阶段零启动态闭包与信号滞留。
   - **统一的 `static:start:end` 规则（覆盖 `shutdown()` 中断、外部 `options.signal` 中止与钩子抛错）**：
     - 若当前钩子抛错，或该单元有钩子（含首个或剩余 `startHooks`）因中止被跳过 → 发射 `{ unit, ok: false, error }`，其中 `error` 与按优先级 1/2/3 归一化后的 `primaryError` / `startAbortResult` 为**同一对象**（`StaticRuntime.start` 接收统一的中止/归因解析回调，保证单一构造源）；
     - 若该钩子本就是该单元最后一个 `startHook` 且无错返回（即使期间触发中止）→ 发射 `{ unit, ok: true }`。
2. **`start()` 正常完成**：
   - 全部条目执行完毕后，在与切至 `"running"` 同一个同步步骤内复检是否已在微任务间隙收到 `shutdown()` 中断或外部 `options.signal` 已中止，检查后立即释放信号桥接；若均未触发 → 同步切至 `"running"`，发射 `start:end { ok: true }`，resolve。
3. **`start()` 失败（某 `onStart` 抛错，或外部 `options.signal` 中止，含调用时已处于 aborted 态）且未被 `host.shutdown()` 抢占**：
   - 切至 `"shutting_down"` 进入回滚态；**不急切创建 `inFlightShutdown`**，仅当回滚期间首次收到合法的外部并发 `host.shutdown()` 时**惰性创建**共享 `inFlightShutdown`（避免无人调用 `shutdown()` 时脏回滚触发 `unhandledRejection`；后续并发调用复用同一 Promise，且不重复发射 `shutdown:start` / `shutdown:end`）；
   - 发射 `start:rollback:start { primaryError, staticStopUnitCount, dynamicCount, staticDisposeUnitCount }`；
   - 依次 best-effort 执行 **3 段完整清理（3 段事件统一携带 `reason: "rollback"`，Stage 1 → 2 → 3 以 `try / finally` 串联，且 `dynamicRuntime = null` 推迟至 Stage 2 动态卸载之后，确保 Stage 1 期间 `inspect().dynamicPlugins` 与 `mountedPlugins()` 保持完整挂载）**：
     - **Stage 1（`onStop`）**：对 `enteredStopEntries`（含当前失败单元，逆拓扑 + 单元内 LIFO）执行 `onStop(defaultSignal)`（传入全新的未中止 `AbortSignal`，绝不透传已中止的启动信号）；
     - **Stage 2（动态卸载）**：`dynamicRuntime.dispose("rollback")` 逆序同步卸载全部已挂载动态插件；
     - **Stage 3（静态销毁）**：`staticRuntime.dispose("rollback")` 逆拓扑 + 单元内 LIFO 执行全部静态 `onDispose`；
   - 发射 `start:rollback:end { failures }`，清理状态并清空 `inFlightShutdown`，切至 `"stopped"`，发射 `start:end { ok: false, error: finalStartError }`（`finalStartError` 与 `start()` 最终 reject 值一致，脏回滚时为 `ROLLBACK_FAILED`，与 `boot:end` 对齐）；
   - `start()` 的 Promise 结算规则与 `boot()` 一致：
     - 清理无错 → 原样透传 `primaryError`；
     - 清理有错 → 抛 `ZeroError("ROLLBACK_FAILED", ..., { cause: primaryError, details: { operation: "start()", failures } })`；
   - 若期间有外部并发 `host.shutdown()` 挂入惰性创建的 `inFlightShutdown`，该 `shutdown()` Promise 在切至 `"stopped"` 后仅反映清理结果（清理 0 错 resolve，清理有错 reject `ZeroError("DISPOSE_FAILED", ..., { details: { operation: "shutdown()", failures } })`）。
4. **`starting` 期间被 `host.shutdown({ signal: stopSignal })` 中断（含在途 `onStart` 内部同步调用 `host.shutdown()`，以及所有同步 `onStart` 刚跑完、尚未切入 `"running"` 前的微任务间隙）**：
   - 采用**单控制流协作**：`runShutdown` 仅同步校验参数、建立 `inFlightShutdown`、切至 `"shutting_down"`（发射 `phase:change`）、记录 `stopSignal`，并在观察者守卫之外触发内部 `startAbortController.abort(startAbortedError)`；随后由 `runStart` 所在同一条异步链等待当前在途的单个 `onStart` 钩子 settle（不丢弃在途资源初始化，捕获其同步/异步抛错，用布尔 `hookThrew` 兼容 `throw undefined`，避免 `unhandledRejection`），跳过该单元剩余未执行 `startHooks` 及后续所有单元；
   - 即使 `onStart` 内部同步调用 `host.shutdown()` 后紧接着又抛出异常，也优先按本路径（`shutdown()` 抢占）收敛，不误入第 3 点回滚事件流；
   - 发射 `shutdown:start { fromPhase: "starting", staticStopUnitCount, dynamicCount, staticDisposeUnitCount }`，执行完整 **3 段停机（3 段事件统一携带 `reason: "shutdown"`）**：`enteredStopEntries` 执行 `onStop(stopSignal)` → 动态卸载 → 静态 `onDispose`；
   - 清理状态（释放 `stopSignal` 与 `inFlightShutdown` 等全部引用），切至 `"stopped"`（发射 `phase:change`），按固定顺序依次发射 **`start:end { ok: false, error: startAbortResult }` → `shutdown:end { failures }`**；
   - 两个 Promise 均在状态切至 `"stopped"` 后结算：`start()` Promise 恒以 `ZeroError("START_ABORTED")` reject（无论 3 段停机是否出错，清理错误归口到 `shutdown()`）；`shutdown()` Promise 按 3 段清理结果 resolve 或 reject `ZeroError("DISPOSE_FAILED")`。
5. **`START_ABORTED` 归因优先级与防自引用规则**：
   - **优先级 1（被 `host.shutdown()` 抢占）**：构造 `ZeroError("START_ABORTED", ..., { details: { reason: "shutdown" } })`；仅当 `hookThrew === true` 且 `!Object.is(hookError, startAbortedError)` 时才附带 `{ cause: hookError }`（用布尔 `hookThrew` 兼容 `throw undefined`，并防止钩子调用 `signal.throwIfAborted()` 抛出 `startAbortedError` 本身导致自引用 `err.cause === err` 或双重包装）。
   - **优先级 2（未被 `shutdown()` 抢占，但在 `onStart` 阶段结束前外部 `options.signal.aborted === true`）**：统一构造 `primaryError = ZeroError("START_ABORTED", ..., { cause, details: { reason: "signal" } })`——若 `hookThrew === true` 且 `!Object.is(hookError, userSignalReason)` 则 `cause` 取 `hookError`，否则取 `userSignalReason`（若读取 `userSignal.reason` 抛错则安全忽略、省略 `cause`，确保调用 `signal.throwIfAborted()` 与忽略 signal 直接返回的钩子行为一致）；随后走第 3 步回滚规则（脏回滚再包为 `ROLLBACK_FAILED`）。
   - **优先级 3（未被中止且钩子抛错）**：原样将钩子抛出的值作为 `primaryError`（完整兼容 `undefined`、原始值与不可打印对象）。
6. **外部 `options.signal` 与内部 `AbortController` 桥接及默认信号**：
   - 优先通过 `AbortSignal.any([userSignal])` 构造隔离的内部派生信号桥接真实中止（沿 `AbortSignal` 内部中止算法传播，不受外部 `stopImmediatePropagation()` 与手动派发 `dispatchEvent(new Event("abort"))` 影响），在不支持 `AbortSignal.any` 的旧运行时自动降级为带 `AbortSignal.prototype.aborted` 校验的非 `once` `EventTarget.prototype` 监听；以外部信号实际的 `AbortSignal.prototype.aborted` 状态作为唯一取消真值来源，读取 `userSignal.reason` 同样优先使用 `AbortSignal.prototype` 访问器并做防御性容错，在切至 `"running"` 的同一同步步骤内（或进入回滚/停机前）解绑并释放桥接，零监听器泄漏且兼容全运行时；
   - 未传 `options.signal` 时，**每次停机或回滚按需单次创建全新的 `new AbortController().signal`**（**禁止使用模块级共享常量**，避免任意 `onStop` 钩子注册 `abort` 监听未移除导致跨 `Host` 闭包泄漏或实例属性污染），并在切至 `"stopped"` 时释放全部信号引用。

### 3.4 错误体系与可观测性更新

1. **`errors.ts`**：
   - `ZeroErrorCode` 新增 1 项：`"START_ABORTED"`（共 15 项）；`ZeroErrorDetailsTable` 为其定义 `{ readonly reason: "shutdown" | "signal" }`；
   - 新增 `StaticStopFailure`（`stage: "stop"`，字段与 `StaticDisposeFailure` 对称：`pluginId`、`unitKind`、`serviceId`/`runName`、`unitLabel`、`hookIndex`、`error`）；
   - `DisposeFailure = StaticStopFailure | DynamicDisposeFailure | StaticDisposeFailure`；
   - `freezeDisposeFailure` 与 `formatDisposeFailure` 支持 `stage === "stop"`（格式化为 `${unitLabel} onStop[${hookIndex}]: ...`）。
2. **`HostSnapshot` 7 态稳态投影**（遵循 [zero-layer1-simplification/PLAN.md](../zero-layer1-simplification/PLAN.md) 的推拉分工原则：`HostSnapshot` 保持 4 字段已提交稳态投影，不新增字段或影子状态机）：

   | 字段 | `created` / `booting` | `booted` | `starting` | `running` | `shutting_down` | `stopped` |
   | --- | --- | --- | --- | --- | --- | --- |
   | `phase` | `"created"` / `"booting"` | `"booted"` | `"starting"` | `"running"` | `"shutting_down"` | `"stopped"` |
   | `staticPlugins` | `[]`（原子未提交） | 全部静态插件 ID | 全部静态插件 ID | 全部静态插件 ID | 保持至 Stage 3 静态清理结束 | `[]` |
   | `services` | `[]`（未冻结） | 全部已冻结服务 | 全部已冻结服务 | 全部已冻结服务 | 保持至 Stage 3 `registry.clear()` | `[]` |
   | `dynamicPlugins` | `[]` | 当前已挂载动态插件 | 保持不变（不可热插拔） | 当前已挂载动态插件 | Stage 1（`onStop`）**保持完整挂载**；Stage 2 逐个缩减；Stage 3 为 `[]` | `[]` |

3. **`observer.ts`（`HostEvent` 与 `freezeHostEvent`）**：
   - `HostEvent` 新增（所有 `unit` 字段统一使用轻量 `StaticUnitIdentity`）：
     - `start:start`（`{ unitCount: number }`，**严格统计注册了 `onStart` 即 `startHooks.length > 0` 的静态单元数**，不含仅有 `onStop` 的被动排空单元，与 `static:start:start/end` 事件对数量精确一致）/ `start:end`（`{ ok: true } | { ok: false, error: unknown }`，`error` 为 `start()` 最终 reject 值）
     - `static:start:start`（`{ unit: StaticUnitIdentity, hookCount }`）/ `static:start:end`（`{ unit: StaticUnitIdentity, ok: true } | { unit: StaticUnitIdentity, ok: false, error }`）（仅 `startHooks.length > 0` 触发）
     - `start:rollback:start`（`{ primaryError, staticStopUnitCount, dynamicCount, staticDisposeUnitCount }`，其中 `staticStopUnitCount` 严格为已进入且 `stopHooks.length > 0` 的单元数，与 `shutdown:start` 字段命名一致）/ `start:rollback:end`（`{ failures }`）
     - `static:stop:start`（`{ unit: StaticUnitIdentity, reason: "rollback" | "shutdown", hookCount }`）/ `static:stop:end`（`{ unit: StaticUnitIdentity, reason, failures }`）（仅 `stopHooks.length > 0` 触发）
   - `shutdown:start` 扩展 `fromPhase: "created" | "booted" | "starting" | "running"` 并补充 `staticStopUnitCount: number`（已进入且 `stopHooks.length > 0` 的单元数，`"created"` / `"booted"` 为 `0`）；
   - `boot:unit:end` 补充 `startHookCount: number`、`stopHookCount: number`（与 `disposeHookCount` 对称）；
   - `freezeHostEvent` 同步为 `start:rollback:end` 与 `static:stop:end` 深度冻结 `failures`。

4. **`StaticRuntimePhase` 内部子状态机**：
   - `StaticRuntimePhase` 扩展为 `"idle" | "booting" | "booted" | "starting" | "running" | "halting" | "stopping" | "stopped" | "disposing" | "disposed"`（模块内部自防御边界，不对外导出）：
     - `boot()`：`"idle" -> "booting" -> "booted"`（失败回滚落 `"disposed"`）；
     - `start()`：仅允许 `"booted"`，`"booted" -> "starting" -> "running"`（成功）或 `"halting"`（失败/被中断，禁止二次 `start()`，等待后续 `stop()` / `dispose()`）；
     - `stop(signal, reason)`：允许 `"running" | "halting"`，`"-> stopping -> stopped"`（`enteredStopEntries.splice(0)` 逆序执行；`"stopped"` / `"disposed"` 幂等返回 `[]`；其余阶段拒 `INVALID_PHASE`）；
     - `dispose(reason?)`：`"idle"` 同步清空转 `"disposed"`；`"disposed"` 幂等返回 `[]`；`"booted" | "running" | "halting" | "stopped"` 转 `"disposing" -> "disposed"`（入口同步清空未执行的 `lifecycleEntries` 与 `disposeEntries.splice(0)`，其余进行中态拒 `INVALID_PHASE`）。

---

## 4. 源码与文档改造清单

### 4.1 生产源码
| 文件 | 改动摘要 |
| --- | --- |
| `packages/zero/src/layer0/context.ts` | 新增 `LifecycleHook` 类型；`BootContext` 新增 `onStart` / `onStop` 及完整的防误用 JSDoc 区分说明 |
| `packages/zero/src/layer0/index.ts` | 补充导出 `type LifecycleHook` |
| `packages/zero/src/layer1/errors.ts` | 新增 `"START_ABORTED"` 错误码与 `StaticStopFailure`；扩展 `DisposeFailure`、`freezeDisposeFailure`、`formatDisposeFailure` |
| `packages/zero/src/layer1/validate.ts` | 泛化 `assertHookFunction(hook, context, hookName?)` 支持 `onStart` / `onStop` / `onDispose` 精确报错；新增 `validateSignalOptions(options, context)`（单次读取 + `instanceof AbortSignal` + 原型 `aborted` 访问器品牌校验防伪造原型与自有属性遮蔽）及安全读取 `AbortSignal` 原型访问器辅助 |
| `packages/zero/src/layer1/scope.ts` | `createBootUnitScope` 收集 `startHooks` / `stopHooks` / `disposeHooks`，并在 `revoke()` 时统一撤销且置空闭包持有的数组引用槽（`slot = null` 而非 `length = 0`，防止外部滞留已撤销 `BootContext` 钉住钩子闭包）；新增 `runAsyncStopHooks` |
| `packages/zero/src/layer1/phase.ts` | `HostPhase` 扩至 7 态；`runBoot` 成功落 `"booted"` 并补齐 `"created"` 态 `syncBusy` 守卫；放宽 `runSyncMutation`（`booted \| running`）与 `runSyncRead`（`booted \| starting \| running`）；`runShutdown` 将 `syncBusy` 守卫提前至 `"stopped"`/`"created"`/`"shutting_down"` 之前并修复 `REENTRANT_OPERATION` 的 `phase: currentPhase`；新增 `runStart` 与 `starting` 态单控制流可中断的 `runShutdown` 统一协调逻辑（校验期 `syncBusy` 守卫、回滚期校验先行后再惰性创建 `inFlightShutdown`、`finally` 清空启动中断句柄防 GC 滞留） |
| `packages/zero/src/layer1/static_runtime.ts` | 仅对成功且含 `onStart`/`onStop` 的单元维护轻量 `lifecycleEntries`，`start()` 入口 `splice(0)` 移交所有权自动释放 `startHooks`；新增 `start(signal, resolveAbort)`、`stop(signal, reason)`、`stoppableUnitCount()`；`dispose(reason?: "rollback" \| "shutdown")` 入口同步清空 `lifecycleEntries` 并支持区分回滚/停机事件原因；`clearState()` 同步清空 `lifecycleEntries` 与 `enteredStopEntries` |
| `packages/zero/src/layer1/dynamic_runtime.ts` | `dispose(reason?: "rollback" \| "shutdown")` 支持透传事件原因（默认 `"shutdown"`），使 `start()` 失败回滚的 3 段清理事件统一为 `"rollback"` |
| `packages/zero/src/layer1/observer.ts` | 扩展 `HostEvent`（`start:*` / `static:start:*` / `start:rollback:*` / `static:stop:*`，统一复用 `StaticUnitIdentity`）与 `freezeHostEvent`（补齐 `start:rollback:end` 与 `static:stop:end` 的 `failures` 深度冻结） |
| `packages/zero/src/layer1/host.ts` | `Host` 新增 `start(options?)` 与 `shutdown(options?)`，串接 3 段停机与 `start()` 失败/中断回滚，按次创建默认 `AbortSignal` 并在结算后释放全部信号引用 |
| `packages/zero/src/layer1/index.ts` | 补充导出 `type HostStartOptions`、`type HostShutdownOptions`、`type StaticStopFailure` |

### 4.2 文档更新与清理
| 文件 | 改动摘要 |
| --- | --- |
| `packages/zero/src/layer0/README.md` | 更新三层嵌套生命周期说明、新增 `onStart` vs `onStop` vs `onDispose` 完整对照表与误用反例（含半启动容错与 `shutting_down` 期 `host.use()` 说明）、替换旧 `LifecycleService` 章节为原生 `ctx.onStart` / `ctx.onStop` 范式 |
| `packages/zero/src/layer1/README.md` | 更新第 1 节“不负责什么”与第 8 节“核心设计取舍”（移除旧“不内置开闸生命周期/不内置 `AbortSignal`”描述）；更新 7 态状态机图、9×11 方法可用性矩阵、7 态 `HostSnapshot` 投影表、3 段停机与 `start()` 中断契约、更新 15 错误码与 `HostEvent` 列表（补充 `onStart`/`onStop` 内禁止 `await host.shutdown()` 死锁警示与 `onStart`/`onStop` 非去重栈语义） |
| `doc/plan/zero-layer2/README.md` → `PLAN.md` | 统一重命名为 `PLAN.md`，将 `src/layer2/lifecycle/` 从 Layer 2 候选池移除并注明已沉淀进 Layer 0/1 `Host` 原生能力；同步更新 `doc/plan/zero-layer2/` 下 8 份 step/review 文档中指向 `./README.md` 的链接 |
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
  - `start()` 失败（同步抛错 / 异步 reject / `throw undefined` / 外部 `options.signal` 已中止或中途 abort，含钩子调用 `signal.throwIfAborted()` 与多钩子跳过剩余钩子、以及 `onStart` 抛业务错后回滚期间 `options.signal` 才超时不误报）触发已进入单元 `onStop`（含失败单元自身半启动回滚，且收到全新未中止 `AbortSignal`）→ 动态卸载 → 静态 `onDispose` → `"stopped"`，验证 3 段事件统一携带 `reason: "rollback"`、主错误透传与 `ROLLBACK_FAILED` 聚合，以及无人调用并发 `shutdown()` 或回滚期调用 `shutdown(invalidOptions)` 时脏回滚零 `unhandledRejection`；
  - `starting` 期间并发 `host.shutdown({ signal })` 中断在途 `onStart`（含 `onStart` 内部同步调用 `host.shutdown()` 返回/抛错两条路径、钩子调 `signal.throwIfAborted()` 无自引用 `cause`、钩子抛独立错带 `cause`、同步 `onStart` 刚跑完尚未切 `"running"` 的微任务间隙中断）、跳过后续单元、完成 3 段停机（`reason: "shutdown"`），验证 `start:end` → `shutdown:end` 顺序且两者均在 `"stopped"` 后结算（`start()` 恒报 `START_ABORTED`、`shutdown()` 正常 settle / 报 `DISPOSE_FAILED`）；
  - `start()` 失败回滚中并发 `host.shutdown()` 复用惰性创建的在途停机 Promise（清理 0 错 resolve、清理有错报 `DISPOSE_FAILED` 且 `operation: "shutdown()"`，与 `start()` 的 `ROLLBACK_FAILED` `operation: "start()"` 互不干扰）；
  - `start(invalidOptions)` / `shutdown(invalidOptions)` 在全部非拒绝阶段（含 `created` / `shutting_down` / `stopped`）零副作用拒绝 `INVALID_ARGUMENT`，含伪造 `Object.create(AbortSignal.prototype)` 与自有属性遮蔽 `Object.create(AbortSignal.prototype, { aborted: { value: false } })`、恶意 `options.signal` getter 重入 `boot()`/`start()`/`shutdown()`（拒 `REENTRANT_OPERATION` 且不改变 phase）与抛错（纯 Promise 拒绝、不改 phase）；
  - `shutdown({ signal })` 传入已中止的 `signal` 时绝不跳过任何 `onStop`、动态卸载或静态 `onDispose`；
  - `onStart` / `onStop` 非函数入参报 `INVALID_ARGUMENT`、撤销后调用报 `CONTEXT_REVOKED`、重复注册不去重；
  - `onStop` 失败不阻断后续 `onStop`、动态卸载与静态 `onDispose`，统一聚合至 `DISPOSE_FAILED`（含 `stage: "stop"` 归属信息与不可打印值安全格式化）；
  - 与 Layer 2 `ScopedMap` / `Pipeline` / `EventBus` 端到端联调：验证 `onStop` 排空期间动态插件与静态 `DisposeScope` 能力均 100% 存活，排空结束后才卸载与清空。
- **既有 Layer 1 单元测试同步更新**：
  - `dynamic_runtime_test.ts`、`phase_test.ts`、`scope_test.ts`、`static_runtime_test.ts`、`errors_test.ts`、`validate_test.ts`、`host_boot_test.ts`、`host_dynamic_test.ts`、`host_shutdown_test.ts`、`inspect_test.ts`、`observer_test.ts`（适配 `boot()` 后为 `"booted"`、`dispose("rollback")`、新增 `start()` / 7 态矩阵 / 7 态 `HostSnapshot` 投影 / 事件计数与深度冻结）。
- **`test/boundary/zero_dependencies_test.ts`**：
  - 验证零外部依赖与零新增运行时导出符号保持全绿。

### 5.2 形式化/专项验证套件同步升级
- **`test/verification/state_machine/`**（`oracle.ts`、`runner.ts`、`state_machine_test.ts`）：将 `start()`、`"booted"` / `"starting"` 与 `START_ABORTED`（15 个错误码全覆盖自审计 + `phasesObserved.booted > 0` + 并发自审计覆盖 `starting` 态）纳入黑盒状态机参考模型、静默态检查（`"booted" | "running"`）及 `starting` 期并发 `shutdown()` 交错验证；
- **`test/verification/async_interleaving/async_interleaving_test.ts`**：适配 `"booted"` 并新增 `start()` 与并发 `shutdown()`（含同步 `onStart` 微任务间隙中断与脏回滚无 `unhandledRejection`）交错时序场景；
- **`test/verification/graph/graph_property_test.ts`**：适配 `"booted"` 并验证随机 DAG 下 `onStart` 正拓扑与 `onStop` 逆拓扑顺序不变量；
- **`test/verification/gc/`**（`gc_leak_test.ts`、`cross_runtime_smoke.ts`）：扩展三段式 GC 回收验证（`"booted"` 期释放 `BootUnit`/未命中 `optDeps` → `"running"` 期释放 `onStart` 闭包/`start(options)`/`AbortController` 且滞留已撤销 `BootContext` 不钉住钩子 → `"stopped"` 期释放 `onStop`/`stopSignal`/`onDispose`/服务实例，以及 `"booted"` 跳过 `start()` 直接 `shutdown()` 时释放未执行的 `onStart`/`onStop` 闭包），并在 `cross_runtime_smoke.ts` 补一条 `start`/`stop` + `AbortSignal` 跨运行时烟雾校验。

---

## 6. 退出标准（DoD）

1. `bun run lint` 全绿（`fmt --check`、`bun check`、`sheriff verify`、`oxlint --import-plugin -D import/no-cycle --deny-warnings`、`knip-bun --production`）；
2. `bun run test` 全量通过（含所有 Layer 0/1/2、boundary 与 verification 套件）；
3. Layer 0/1 核心文件覆盖率保持高水准（新增分支全覆盖），且严格 `tsc` 探针（`--exactOptionalPropertyTypes --noUncheckedIndexedAccess --noPropertyAccessFromIndexSignature --isolatedDeclarations`）对 `src/index.ts` 0 报错；
4. 复查 `BootContext`、`Host` 与两份 README 中对 `onStart` / `onStop` / `onDispose` 的区分注释与反例清晰无歧义。
