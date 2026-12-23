# `@escyezi/zero` Layer 1 可维护性精简实施指南（Plan 2）

**状态**　已完成（全部 3 个批次实现、[独立审查](./PLAN2-REVIEW.md)、[整改与优化收口](./PLAN2-REVIEW-FIX.md)、回归与严格类型检查均通过）。

**定位**　本指南是 [PLAN.md](./PLAN.md) 的高性价比精简版，聚焦第一档与第二档高收益改动，刻意跳过低收益项。

**前置已完成**　回调 `this` 隔离、按 Host 阶段发布快照、对齐最新 Bun 运行时基线并移除 `AbortSignal.any` 降级路径（[R2-02](../zero-host-lifecycle/REVIEW2.md) 已收口）。

**不变红线与已知时序取舍**
- [公开导出](../../../packages/zero/src/layer1/index.ts)、七个宿主阶段、15 个错误码、事件顺序、快照可见性与 Promise 引用语义保持 100% 稳定。
- 拆平 `phase.runBoot` / `phase.runStart` 回调层后，空/同步 `boot()` 与 `start()` 较旧版 `4b18f2d` 减少 1 拍多余微任务跳数（经 [PLAN2-REVIEW-FIX.md](./PLAN2-REVIEW-FIX.md) 确认采纳方案 A，按 [生命周期契约](../../../packages/zero/src/layer1/README.md) 的实际阶段语义而非固定微任务轮数执行，已在测试中固定新基线）。
- 沿用零运行时依赖、Web 标准优先与 Sheriff 分层边界（`layer0` ← `layer1` ← `layer2`），零循环依赖（`oxlint import/no-cycle`）。
- 遵循 [生命周期契约](../../../packages/zero/src/layer1/README.md) 的 54 格状态可用性矩阵与三段清理顺序。

---

## 1. 范围取舍：做什么 & 明确不做什么

### 本轮实施（3 个聚焦批次）

| 批次 | 内容 | 核心收益 |
| --- | --- | --- |
| **批次 1** | 拆分 [host_start_test.ts](../../../packages/zero/test/layer1/host_start_test.ts) + 抽离 `start_cancellation.ts` | 先立细粒度回归安全网；将 `host.start()` 中 ~110 行取消桥接与归因状态收口为独立单测对象 |
| **批次 2** | 统一 `inFlightShutdown` + 拆平 [host.ts](../../../packages/zero/src/layer1/host.ts) ↔ [phase.ts](../../../packages/zero/src/layer1/phase.ts) 回调协议（含 `runBoot`） | 消除 `StartHandlers`/`ShutdownHandlers`/`ActiveStartSession` 回调反转与两套停机结算路径，三条生命周期主路在 `host.ts` 线性可读，`phase.ts` 从 645 行瘦身至 ~180 行 |
| **批次 3** | 统一 `DUPLICATE_SERVICE` 错误构造 + 收紧 [scope.ts](../../../packages/zero/src/layer1/scope.ts) 闭包引用 + 合并 `StaticRuntimePhase` 的 `"halting"` | 消除三处重复错误构造，封堵撤销上下文残留闭包的潜在 GC 缺口，去掉无行为差异的内部状态 |

### 明确跳过（性价比偏低，保持现状）

- **保留 [planner.ts](../../../packages/zero/src/layer1/planner.ts) 的唯一性校验**：`planStaticBoot` 为缺依赖诊断本就需构建 `providerByRef` 与 `providerById`，删重检仅省 ~25 行却破坏其独立单测契约。
- **保留 [static_runtime.ts](https://github.com/escyezi/uniz/blob/0ca17edc2fea49fd32ebb0d4f52801fa596b2f9b9e8b2dda778e35488dcfdcb4/packages/zero/src/layer1/static_runtime.ts) 的两段外层逆序循环**：`runStaticDisposeEntries` 与 `stop` 各约 20 行，内层已通过 `runAsyncUnitHooks` 复用；外层涉及不同 `HostEvent` 判别联合类型，强行合并反增回调或断言复杂度。
- **保留 [dynamic_runtime.ts](https://github.com/escyezi/uniz/blob/0ca17edc2fea49fd32ebb0d4f52801fa596b2f9b9e8b2dda778e35488dcfdcb4/packages/zero/src/layer1/dynamic_runtime.ts) 的内部 `busy` 守卫**：约 15 行代码，保留其作为独立可单测子模块的防重入契约。

---

## 2. 目标模块职责与依赖拓扑

Layer 1 内部维持严格单向 DAG（`start_cancellation.ts` 位于 `errors` / `validate` 之上、`host` 之下）：

```mermaid
flowchart LR
    errors["errors.ts"]
    validate["validate.ts"]
    phase["phase.ts"]
    cancel["start_cancellation.ts (新增)"]
    planner["planner.ts"]
    observer["observer.ts"]
    registry["registry.ts"]
    scope["scope.ts"]
    srun["static_runtime.ts"]
    drun["dynamic_runtime.ts"]
    host["host.ts"]

    errors --> validate
    errors --> phase
    errors --> cancel
    validate --> cancel
    errors --> planner
    validate --> planner
    planner --> observer
    errors --> registry
    validate --> registry
    observer --> registry
    errors --> scope
    validate --> scope
    planner --> scope
    observer --> scope
    registry --> scope
    planner --> srun
    observer --> srun
    registry --> srun
    scope --> srun
    observer --> drun
    registry --> drun
    scope --> drun
    phase --> host
    cancel --> host
    observer --> host
    registry --> host
    srun --> host
    drun --> host
```

| 模块 | 精简后职责 |
| --- | --- |
| [host.ts](../../../packages/zero/src/layer1/host.ts) | 线性编排 `boot` / `start` / `shutdown`、三段清理、并发 `inFlightShutdown` 共享与事件发射 |
| [phase.ts](../../../packages/zero/src/layer1/phase.ts) | 7 态单调转换唯一写入口（含合法转换校验）、`observerDepth` 与 `syncBusy` 守卫、异步前置校验门控 |
| `start_cancellation.ts`（新增） | 单次启动的 `AbortSignal.any` 桥接、解绑、停机抢占中断与 `START_ABORTED` 归因/防自引用 |
| [errors.ts](../../../packages/zero/src/layer1/errors.ts) | `ZeroError` 体系、清理聚合与统一的 `createDuplicateServiceError` 工厂 |
| [scope.ts](../../../packages/zero/src/layer1/scope.ts) | 注册收集（轻量 `pluginId` 索引）、可撤销上下文（统一置空内部槽位）与钩子执行 |
| [static_runtime.ts](https://github.com/escyezi/uniz/blob/0ca17edc2fea49fd32ebb0d4f52801fa596b2f9b9e8b2dda778e35488dcfdcb4/packages/zero/src/layer1/static_runtime.ts) | 静态单元装配、启停与释放（移除冗余 `"halting"` 态，由 `enteredStopEntries` 精确表达停机范围） |

---

## 3. 分批实施细则

每个批次可独立提交、验证与回退。前一批次全量检查通过后再进入下一批次。

### 批次 1：拆分启动测试 + 抽离 `start_cancellation.ts`

#### 1.1 拆解 [host_start_test.ts](../../../packages/zero/test/layer1/host_start_test.ts)
- [x] 将现有 12 个巨型用例中彼此独立的场景拆成可单独运行的 `test(...)`，按以下维度分组（不删减断言）：
  1. 正常三层生命周期顺序与非去重钩子；
  2. 跳过 `onStop` 场景（`booted` 停机、`boot` 回滚）；
  3. 启动钩子失败回滚（干净回滚、`throw undefined`、脏回滚、`unhandledRejection`）；
  4. 外部 `options.signal` 中止（启动前已中止、钩子内 `throwIfAborted`、多钩子跳过、观察回调同步取消跳过首个钩子、最后一个微任务窗口、事件传播中断与合成事件、回滚期迟到超时）；
  5. `host.shutdown({ signal })` 抢占 `starting`（`throwIfAborted` 防自引用、独立错误置入 `cause`、钩子内同步停机、微任务间隙、并发停机加入回滚）；
  6. 参数前置校验、钩子参数校验与 Layer 2 端到端集成。
- [x] 先只做测试拆分并跑通基线，确认行为覆盖零回退。

#### 1.2 新增 `packages/zero/src/layer1/start_cancellation.ts`
- [x] 从 [validate.ts](../../../packages/zero/src/layer1/validate.ts) 迁入 `addAbortListenerOnce` 与 `tryReadAbortSignalReason`（`validateSignalOptions` 与 `readAbortSignalAborted` 被 `start()` 和 `shutdown()` 共用，留在 `validate.ts`）。沿用仅使用原生 `AbortSignal.any` 的实现，不引入降级分支。
- [x] 将 [host.ts](../../../packages/zero/src/layer1/host.ts#L281-L395) 中的 7 个取消相关局部状态与两套归因逻辑收拢为独立对象 `createStartCancellation(userSignal)`，**完全不依赖 `phase.ts` 的回调协议**，使批次 2 重构 `host.ts` ↔ `phase.ts` 时本模块零改动：

```ts
export interface StartCancellation {
  /** Combined AbortSignal passed to static `onStart(signal)` hooks. */
  readonly signal: AbortSignal;
  /** Marks startup as preempted by `host.shutdown()` and aborts `signal` synchronously without throwing. */
  interruptByShutdown(): void;
  /** Reports whether `host.shutdown()` has preempted this startup. */
  isShutdownInterrupted(): boolean;
  /** Reports whether startup is aborted by `host.shutdown()` or external `userSignal`. */
  isAborted(): boolean;
  /**
   * Resolves the error emitted on `static:start:end` and returned on hook failure/skip.
   * Records `hookThrew` / `hookError` so a later microtask-gap `shutdown()` preemption still preserves `cause`.
   * Reuses the same `START_ABORTED` instance when attribution matches, avoiding self-referencing `cause`.
   */
  resolveUnitError(hookThrew: boolean, hookError: unknown): unknown;
  /** Resolves the canonical `START_ABORTED` error rejecting `start()` when preempted by `host.shutdown()`. */
  resolveShutdownAbortError(): ZeroError<"START_ABORTED">;
  /**
   * Synchronously performs the final `userSignal` check right before committing `"running"`
   * and always disposes the external abort bridge.
   */
  finalizeBeforeCommit(canCommit: boolean): ZeroError<"START_ABORTED"> | undefined;
  /** Idempotently detaches the external abort bridge and releases signal/controller references. */
  dispose(): void;
}
```

- [x] 归因与防自引用不变量：
  - 区分「未抛错」「`throw undefined`（`hookThrew === true`）」「抛出信号自身原因」「抛出独立错误」；
  - `interruptByShutdown()` 内部捕获任何同步异常，确保 `shutdown()` 绝不因中止回调同步抛错；
  - 启动失败路径（`!outcome.ok`）立即调用 `dispose()` 解绑并置空 `userSignal`，避免回滚期间迟到的外部超时改写主错误；
  - 成功路径仅在 `finalizeBeforeCommit(canCommit)` 内与切至 `"running"` 同一个同步步骤检查并解绑，中间不新增 `await`。
- [x] 同步新增 `packages/zero/test/layer1/start_cancellation_test.ts`（并将 [validate_test.ts](../../../packages/zero/test/layer1/validate_test.ts) 中属于 `addAbortListenerOnce` / `tryReadAbortSignalReason` 的断言迁过去），覆盖单次解绑幂等、合成事件忽略、`stopImmediatePropagation()` 唤醒、四类错误归因与防自引用。

**批次 1 验收**：`host.start()` 净减 ~100 行，取消逻辑与测试独立清晰，全量 lint 与测试通过。

---

### 批次 2：统一 `inFlightShutdown` + 拆平 `host.ts` ↔ `phase.ts`

#### 2.1 收口 [phase.ts](../../../packages/zero/src/layer1/phase.ts) 为「阶段转换器 + 重入守卫」
- [x] 移除 `BootHandlers`、`StartExecutionControls`、`StartExecutionResult`、`StartRollbackResult`、`StartHandlers`、`ShutdownHandlers`、`ActiveStartSession`、`runBoot`、`runStart`、`runShutdown`、`inFlightShutdown` 与 `finalizeStopped`。
- [x] 收口 `HostPhaseController` 为 6 个精简原语：

```ts
export interface HostPhaseController {
  /** Returns the current monotonic lifecycle phase. */
  phase(): HostPhase;

  /**
   * Validates the monotonic transition table, updates `currentPhase`,
   * and invokes `onPhaseChange(from, to)` synchronously.
   */
  transitionTo(next: HostPhase): void;

  /** Executes an observer callback under `observerDepth`, blocking mutating/read re-entrancy. */
  runObserver(fn: () => void): void;

  /**
   * Checks observer re-entrancy -> allowed phase -> `syncBusy` in canonical priority order,
   * then optionally executes a zero-side-effect validator under the `syncBusy` guard.
   */
  runPreflight<T = void>(
    operation: string,
    isAllowedPhase: (phase: HostPhase) => boolean,
    validate?: () => T,
  ): T;

  /** Guards synchronous mutating operations (`mount`, `mountAll`, `unmount`) in `"booted"` or `"running"`. */
  runSyncMutation<T>(operation: string, fn: () => T): T;

  /** Guards synchronous reads (`use`, `tryUse`) in `"booted"`, `"starting"`, or `"running"`. */
  runSyncRead<T>(operation: string, fn: () => T): T;
}
```

- [x] `transitionTo(next)` 内置 7 态合法转换表，维持 `phase.ts` 作为阶段唯一合法写入口：
  - `created` → `booting` | `stopped`
  - `booting` → `booted` | `stopped`
  - `booted` → `starting` | `shutting_down`
  - `starting` → `running` | `shutting_down`
  - `running` → `shutting_down`
  - `shutting_down` → `stopped`
  - `stopped` → 无

#### 2.2 在 [host.ts](../../../packages/zero/src/layer1/host.ts) 线性展开 `boot` / `start` / `shutdown` 与统一 `inFlightShutdown`
- [x] 用单个 `let inFlightShutdown: PromiseWithResolvers<void> | null = null` 统一普通停机、抢占启动与加入回滚的 Promise 创建、共享与结算（`ensureInFlightShutdown()` + `takeInFlightShutdown()`）：
  - 启动失败自行回滚时**不预创建** `inFlightShutdown`；只有首个并发加入的 `shutdown()` 才惰性创建，避免无人加入时产生 `unhandledRejection`；
  - 正常停机（`booted`/`running`）与抢占启动（`starting`）在任何 `phase:change` 观察者、钩子或取消监听器执行前建立 `inFlightShutdown`；
  - 所有终结路径在 `transitionTo("stopped")` **之前**清空 `inFlightShutdown` 与 `activeStart`，在 `transitionTo("stopped")` 和全部结束事件发出**之后**才结算 Promise。
- [x] `ActiveStartSession` 精简为纯数据载体（零回调转交）：

```ts
interface ActiveStartSession {
  readonly cancellation: StartCancellation;
  shutdownStopSignal: AbortSignal | undefined;
}
```

- [x] `boot()` 与 `start()` 保持为 `async` 方法（前置校验错误自动转为 rejected Promise，绝不同步 throw）；`shutdown()` 保持为**直接返回 `Promise<void>` 的普通函数**（`try { phase.runPreflight(...) } catch (error) { return Promise.reject(error); }`），确保合法并发调用返回**同一 Promise 引用**且后续调用的 `signal` 绝不覆盖首个 `signal`。
- [x] 正常停机（`booted`/`running`）与抢占启动（`starting`）均在 `shutdown()` 返回前**同步执行** `phase.transitionTo("shutting_down")`，确保调用后立即观察 `host.phase() === "shutting_down"`；抢占启动随后在观察者守卫之外同步调用 `session.cancellation.interruptByShutdown()`。
- [x] `start()` 等待 `staticRuntime.start(...)` 后，同步调用 `cancellation.finalizeBeforeCommit(canCommit)`，随后在同一函数中以清晰的三分支完成收口：

| 分支 | 条件 | 清理与事件顺序 | Promise 结算 |
| --- | --- | --- | --- |
| **分支 A（停机抢占）** | `cancellation.isShutdownInterrupted()` | 清 `activeStart` → `cancellation.dispose()` → `shutdown:start` → 三段停机（`reason: "shutdown"`，使用 `session.shutdownStopSignal`）→ 清 `inFlightShutdown` → `stopped` → `start:end` → `shutdown:end` | `inFlightShutdown` 按清理结果 resolve 或 reject `DISPOSE_FAILED`；`start()` 恒 reject `START_ABORTED` |
| **分支 B（启动成功）** | `!execThrew && outcome.ok` 且 `finalizeBeforeCommit` 未中止 | 清 `activeStart` → 同步 `running` → `start:end { ok: true }` | `start()` resolve |
| **分支 C（失败或外部信号取消）** | 启动抛错或 `userSignal` 中止 | 清 `activeStart` → `shutting_down` → `start:rollback:start` → 三段清理（`reason: "rollback"`，全新未中止 signal）→ `start:rollback:end` → 取走惰性 `inFlightShutdown` → `stopped` → `start:end` | 若有加入者则仅按清理结果结算 `inFlightShutdown`；`start()` 清理无错抛主错，有错抛 `ROLLBACK_FAILED` |

#### 2.3 重整 [phase_test.ts](../../../packages/zero/test/layer1/phase_test.ts)
- [x] 删除仅针对旧 `StartHandlers` / `ShutdownHandlers` / `ActiveStartSession` 回调协议的内部耦合测试；
- [x] 保留并精简 `phase.ts` 的独立契约测试：7 态合法/非法转换矩阵、`runPreflight` 错误优先级（observer > phase > syncBusy > validate）、`runSyncMutation`、`runSyncRead`（嵌套只读与恢复外层 `prevBusy`）、`runObserver` 深度隔离与异常恢复；
- [x] 核对原 `phase_test.ts` 中涉及启动回滚、抢占与并发停机的行为场景在 `host_start_test.ts` / `host_shutdown_test.ts` 均有公开 API 覆盖（缺失则补齐）。

**批次 2 验收**：`host.ts` 三条生命周期路径可自上而下直接读完，`phase.ts` 瘦身至 ~180 行，全量测试（含状态机、异步交错与 GC 测试）通过。

---

### 批次 3：重复错误构造、闭包槽位收紧与 `"halting"` 合并

#### 3.1 统一 `DUPLICATE_SERVICE` 错误构造
- [x] 在 [errors.ts](../../../packages/zero/src/layer1/errors.ts) 新增纯数据工厂 `createDuplicateServiceError(params)`（不引入 `layer0` 依赖）：
  - 参数：`{ serviceId, pluginId, existingPluginId, sameReference, verb: "provided" | "bound" }`；
  - 严格保持现有文案与 `details` 结构不变（`scope.ts` 与 `planner.ts` 传 `"provided"`，`registry.ts` 传 `"bound"`）。
- [x] 在 [scope.ts](../../../packages/zero/src/layer1/scope.ts)、[planner.ts](../../../packages/zero/src/layer1/planner.ts)、[registry.ts](../../../packages/zero/src/layer1/registry.ts) 中复用该工厂，保持「同引用优先于同 ID 不同引用」的判定顺序和即时拒绝语义。

#### 3.2 收紧 [scope.ts](../../../packages/zero/src/layer1/scope.ts) 注册期索引与撤销槽位
- [x] 将 `createBootCollector()` 内的 `providerByRef` / `providerById` 从 `Map<..., ProvideUnit>` 改为 `Map<..., string>`（仅存 `pluginId`，避免索引引用工厂闭包）。
- [x] 在 `createBootCollector()` 与 `collectStaticUnits()` 中保证失败退出或 `revoke()` 后不再由滞留的已撤销 `BootRegisterContext` 持有 `collectedUnits` / 索引引用（为 `BootCollector` 增加 `abort()` 或在 `collectStaticUnits` 的 `catch` 中清空收集状态，并在 `createScope` 撤销后置空引用）。
- [x] 在 `createMountScope()` 中对齐 `createBootUnitScope()` 的做法：使用 `let hooksSlot: SyncDisposeHook[] | null = hooks`，在 `revoke()` 时置 `hooksSlot = null`，防止滞留已撤销 `MountContext` 钉住动态 `onDispose` 闭包。
- [x] 在 [gc_leak_test.ts](../../../packages/zero/test/verification/gc/gc_leak_test.ts)（或 `scope_test.ts`）补充回归断言，验证滞留已撤销 `BootRegisterContext`（注册失败后）与 `MountContext`（卸载后）不钉住闭包对象。

#### 3.3 合并 `StaticRuntimePhase` 中的 `"halting"`
- [x] 在 [static_runtime.ts](https://github.com/escyezi/uniz/blob/0ca17edc2fea49fd32ebb0d4f52801fa596b2f9b9e8b2dda778e35488dcfdcb4/packages/zero/src/layer1/static_runtime.ts) 中将 `StaticRuntimePhase` 从 10 态精简为 9 态，移除 `"halting"`：`start()` 失败或中止时与成功路径一样切至 `"running"`（表示「已进入启动阶段、可按 `enteredStopEntries` 执行 `stop()` 与 `dispose()`，且拒绝二次 `start()`」）。
- [x] 精简 [host.ts](../../../packages/zero/src/layer1/host.ts#L234) 与 `static_runtime.ts` 中对 `=== "running" || === "halting"` 的双重判断。
- [x] 更新 [static_runtime_test.ts](https://github.com/escyezi/uniz/blob/0ca17edc2fea49fd32ebb0d4f52801fa596b2f9b9e8b2dda778e35488dcfdcb4/packages/zero/test/layer1/static_runtime_test.ts#L550-L595) 中对 `"halting"` 内部态名称的断言为 `"running"`，保留失败后拒二次 `start()`、仅对已进入单元执行 `stop()` 再 `dispose()` 的全部行为断言。

**批次 3 验收**：三处 `DUPLICATE_SERVICE` 构造统一、撤销上下文无残留闭包引用、`StaticRuntimePhase` 精简为 9 态，全量检查通过。

---

## 4. 验证与完成标准

每个批次完成后按需跑相关测试，提交前在 `uniz` 根目录执行完整检查：

```sh
bun test ./packages/zero/test/layer1
bun test ./packages/zero/test/verification
bun run lint
bun run test
git diff --check
```

- [x] 公开导出、七阶段方法矩阵、快照原子可见性、事件顺序、错误对象与并发 `shutdown()` Promise 引用语义全部不变；拆平回调层带来的 1 拍微任务跳数收紧已按 [PLAN2-REVIEW-FIX.md](./PLAN2-REVIEW-FIX.md) 方案 A 确认并固化至测试（[host_start_test.ts](../../../packages/zero/test/layer1/host_start_test.ts)、[host_start_rollback_test.ts](../../../packages/zero/test/layer1/host_start_rollback_test.ts)、[host_start_abort_test.ts](../../../packages/zero/test/layer1/host_start_abort_test.ts)、[host_start_shutdown_test.ts](../../../packages/zero/test/layer1/host_start_shutdown_test.ts)）。
- [x] 三段清理严格保持：已进入单元逆序 `onStop` → 逆序动态卸载 → 逆序静态 `onDispose`（含被动排空单元与失败单元）。
- [x] 状态机、异步交错、依赖图性质、GC 与规模深度测试全绿，无新增运行时依赖或循环导入。
- [x] 同步更新 [zero-layer1-maintainability/PLAN.md](./PLAN.md)、[PLAN2-REVIEW.md](./PLAN2-REVIEW.md) 与 [PLAN2-REVIEW-FIX.md](./PLAN2-REVIEW-FIX.md) 状态引用及验收结论。
