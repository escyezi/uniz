# Layer 1 可控异步交错与微任务时序测试计划（Deterministic Async Interleaving）

## 1. 目标与定位

近期 Layer 1 修复的两个真实缺陷（同步 `create()`/`execute()` 经无条件 `await` 产生微任务撤销逃逸窗口、`shutdown()` 在首个 `onDispose` 同步重入前未建立 `inFlightShutdown`）均发生在**同步执行与微任务调度的缝隙**中。这类问题无法靠粗粒度 `setTimeout` 测试可靠捕捉。

本目录使用**手动可控 `Deferred` 门控 + 微任务屏障 + 全局 `unhandledRejection` 哨兵**，确定性地编排各种同步/异步交错时序，锁死每一条竞态与撤销边界。

### 覆盖源码与契约基线
- [host.ts](../../../src/layer1/host.ts)（`boot` 单元执行与回滚、`shutdown` 两段清理与在途 Promise 复用）
- [scope.ts](../../../src/layer1/scope.ts)（`createBootUnitScope`、`runAsyncDisposeHooks`、`runSyncDisposeHooks`）
- [validate.ts](../../../src/layer1/validate.ts)（`isThenable`、`assertNotThenable`）

---

## 2. 确定性调度基础设施

- **`createDeferred<T>()`**：暴露 `{ promise, resolve, reject }`，彻底替代 `setTimeout`，避免时间片抖动造成 flaky test。
- **`flushMicrotasks(turns = 4)`**：显式推进微任务队列，用于精确断言"在当前门控未放开前，某回调尚未执行/某 Promise 尚未 settle"。
- **`withUnhandledRejectionGuard(fn)`**：在每个用例期间监听 `process.on("unhandledRejection", ...)`，用例结束并刷新微任务后强制断言未处理拒绝列表长度为 `0`。

---

## 3. 详细时序与竞态用例矩阵（5 组）

### 3.1 `BootContext` 同步 vs 异步撤销精确窗口
1. **同步成功路径**：同步 `create` / `execute` 内先调用 `queueMicrotask(() => ctx.onDispose(...))` 再返回普通值 → 微任务执行时必抛 `CONTEXT_REVOKED`。
2. **同步抛错路径**：同步 `create` / `execute` 内先调用 `queueMicrotask(() => ctx.onDispose(...))` 再同步 `throw err` → 微任务执行时同样必抛 `CONTEXT_REVOKED`（覆盖异常退出撤销路径）。
3. **异步正常路径**：`async create` / `execute` 在 `await gate.promise` 前后均成功注册 `ctx.onDispose`；在 `gate.resolve()` 且 `create` settle 后的下一个微任务中再调用 `ctx.onDispose` → 必抛 `CONTEXT_REVOKED`。
4. **异步抛错路径**：`async create` 在 `await gate.promise` 后 `gate.reject(err)`，确认 `finally { scope.revoke() }` 立即执行，后续微任务与回滚钩子内再调用 `ctx.onDispose` 均抛 `CONTEXT_REVOKED`。
5. **自定义 Thenable 路径**：
   - 同步调用 `resolve(value)` 的 custom thenable（`{ then(res) { res("v"); } }`）与异步 resolve / reject 的 custom thenable；
   - 嵌套 thenable（thenable resolve 为另一个 `Promise`）；
   - 验证在 `.then()` 回调完成 settle 后上下文被准确撤销，且无多次撤销异常。

### 3.2 `boot()` 挂起与回滚挂起期间的外部并发竞态
1. **正常装配挂起期间**：
   - `const bootPromise = host.boot([slowStaticPlugin])` 在 `await gate.promise` 处暂停；
   - 从外部同步与异步并发调用全部方法：`host.phase()`（`"booting"`）、`host.mountedPlugins()`（`[]`）、`host.boot([])`（reject `INVALID_PHASE`）、`host.shutdown()`（reject `INVALID_PHASE`）、`host.mount` / `mountAll` / `unmount` / `use` / `tryUse`（均同步 throw `INVALID_PHASE`）；
   - 放开 `gate.resolve()` 后，确认 `bootPromise` 正常 resolve、`host.phase() === "running"`，服务可正常读取。
2. **失败回滚挂起期间**：
   - 单元 B 失败触发单元 A 的异步 `onDispose`（阻塞在 `rollbackGate.promise`）；
   - 挂起期间从外部并发探测 `host.phase()`（仍为 `"booting"`）、`host.shutdown()`（reject `INVALID_PHASE`）、`host.boot([])`（reject `INVALID_PHASE`）、`host.use()`（throw `INVALID_PHASE`）；
   - 放开 `rollbackGate.resolve()` 后，确认 `bootPromise` 抛出预期错误、宿主转为 `"stopped"`，之后 `host.shutdown()` 幂等 resolve。
3. **纯同步 `boot()` 的 Promise 完成边界**：
   - 全部静态单元均为同步函数时，`const p = host.boot(syncPlugins)` 仍返回 Promise；公开契约不保证调用返回当下已完成阶段迁移，重复 `boot()` 必须按当前阶段以 rejected Promise 拒绝；
   - `await p` 后确认 `host.phase() === "running"`，随后调用 `host.use(svc)` / `host.mount(dyn)` / `host.shutdown()`，验证服务读取、动态挂载与停机行为一致且不出现中间态错乱；
   - 同步回调返回当下的即时性由第 3.1 节的上下文撤销用例单独锁定。

### 3.3 `shutdown()` 并发与钩子内嵌套调用全矩阵
1. **零静态钩子时的并发 `shutdown()`**：
   - `boot([])` 后连续同步调用 `const p1 = host.shutdown(); const p2 = host.shutdown();`；
   - 断言调用当下 `host.phase() === "shutting_down"`、`p1 === p2`，等待后两者均 resolve 且 `host.phase() === "stopped"`。
2. **Phase 1（动态逆序同步卸载）内全位置探测**：
   - 挂载 `[d1, d2, d3]`，在 `d3`（首个）、`d2`（中间）、`d1`（末个）的 `onDispose` 中分别观测：
     - `host.phase() === "shutting_down"`；
     - `host.mountedPlugins()` 依次为 `[d1, d2]` → `[d1]` → `[]`；
     - 同步调用 `host.shutdown()` 均返回与外层严格相等的 `outerPromise`；
     - 调用 `host.mount` / `host.unmount` / `host.use` / `host.tryUse` 均抛 `INVALID_PHASE`。
3. **Phase 2（静态逆拓扑异步释放）内全位置探测**：
   - 注册 `[s1, s2, s3]` 静态 `onDispose`（均带 `Deferred` 门控）；
   - 在 `s3`（首个）、`s2`（中间）、`s1`（末个）的同步段及 `await` 后的微任务段中分别调用 `host.shutdown()`，均返回同一个未 settle 的 `outerPromise`；
   - 验证在最后一个静态钩子门控放开前，所有外层及嵌套获取的 `shutdown()` Promise 均未 settle；放开后同时 settle 且共享同一结果或同一 `DISPOSE_FAILED` 错误实例。
4. **多时间点外部并发调用 + 停机后幂等性**：
   - 分别在同步触发后、Phase 1 完成后、Phase 2 挂起中发起外部 `host.shutdown()`，全部严格 `=== outerPromise`；
   - 停机因错误 reject 后，再次调用 `host.shutdown()` 立即 resolve（不重抛历史错误）。

### 3.4 严格串行无交错证明
1. **静态单元串行启动**：两个无依赖静态单元 `u1`、`u2` 均持独立 `Deferred` 门控。启动 `boot([p])` 后刷新多轮微任务，断言 `u2.create` 在 `u1` 门控释放前**绝未开始执行**；释放 `u1` 后 `u2` 才开始。
2. **静态清理串行释放**：同一单元及跨单元注册多个异步 `onDispose`（`h1`、`h2`、`h3`），在 `h3` 阻塞期间刷新微任务，断言 `h2` 绝未启动；释放 `h3` 后 `h2` 才启动，以此类推。

### 3.5 未处理 Promise 拒绝零泄漏审计
- 覆盖 `register()`、`mount()`、动态 `onDispose()` 返回以下 3 类 Promise：
  1. 已拒绝的 `Promise.reject(new Error("immediate"))`；
  2. `async () => { throw new Error("async-sync-throw"); }`；
  3. 延迟到下一微任务才 `reject` 的 `Deferred.promise`。
- 断言宿主均以 `ASYNC_NOT_SUPPORTED` 拒绝或记入清理错误，且 `withUnhandledRejectionGuard` 捕获到的未处理拒绝数量严格为 `0`。

---

## 4. 测试文件规划与退出标准

- **建议测试文件**：
  - `packages/zero/test/verification/async_interleaving/async_interleaving_test.ts`
- **运行命令**：
  - `bun test packages/zero/test/verification/async_interleaving`
- **退出标准**：
  - 全套用例零 `setTimeout` 依赖（完全确定性，耗时 `< 200ms`）；
  - 连续运行 20 次零 flaky，全局 `unhandledRejection` 恒为 `0`。
