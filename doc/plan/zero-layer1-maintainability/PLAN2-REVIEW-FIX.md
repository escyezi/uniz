# Layer 1 Plan 2 审查整改与优化决策文档

**状态**　已完成（全部批次实现、独立代码复审、缺口修正与全量验收均通过）。

**依据**　针对 [PLAN2-REVIEW.md](./PLAN2-REVIEW.md) 提出的 R1–R3 发现及 §3.1–§3.5 后续优化清单，结合 [PLAN2.md](./PLAN2.md) 与 [生命周期契约](../../../packages/zero/src/layer1/README.md) 明确每项的取舍、修复方案与验收标准。

---

## 1. 核心发现裁决（R1–R3）

| 编号 | 问题摘要 | 定性 | 决策 | 核心依据与处理方向 |
| --- | --- | --- | --- | --- |
| **R1** | `start()` 提交与回滚较 `4b18f2d` 提前 1 拍微任务 | 拆平回调层导致的微任务跳数变化（非 `R2-01` 缺陷回归） | **采纳方案 A：接受更紧的新时序，不补人为异步边界** | 契约按真实阶段而非固定微任务轮数定义取消与抢占；不引入无业务语义的假 `await`；在文档与回归测试中明示新基线，并补纯调用方异步钩子用例 |
| **R2-a** | 空 `boot([])` 提前 1 拍微任务进入 `booted` | 与 R1 同源（移除 `phase.runBoot` 包装） | **采纳方案 A：接受新时序** | `inspect()` 在实际 `booting` 期仍保持原子隐藏；用公开测试固定正常装配可见时点 |
| **R2-b** | `Symbol.iterator` 抛错数组导致 `boot()` 返回前同步转 `stopped` 并发 `boot:end` | **内部不一致缺陷** | **必须修复**（与静态数组单次复制合并） | 非数组、非法插件、同步 `register`/`create` 抛错均经 `await staticRuntime.boot()` 异步收敛，唯独迭代器抛错同步收敛；将 `assertArray` 与 `boot:start` 统一收口到 `staticRuntime.boot()` 即可一并消除 |
| **R3** | 结束事件观察者可改写 `DISPOSE_FAILED` 摘要；`message` getter 重入时点由 `shutting_down` 变为 `stopped` | **真实行为回退** | **必须修复**（与统一停机结算合并） | 覆盖**全部三条停机路径**（普通停机、启动抢占、回滚并发加入 `shutdown()`）：在 `shutting_down` 且尚未清空 `inFlightShutdown` 时预构造停机错误，事件之后再结算 Promise |

### 1.1 R1 / R2-a 采纳方案 A 的详细说明

1. **为什么不选方案 B（补回旧版 1 拍微任务）**：
   - `4b18f2d` 多出的 1 拍微任务来源于 `phase.runStart` / `phase.runBoot` 外层额外 `await handlers.execute()` 的实现惯性，并非 [生命周期契约](../../../packages/zero/src/layer1/README.md#L161-L171) 承诺的公开语义。
   - 独立审查已确认原 `R2-01` 缺陷（处于 `starting` 阶段中止却提交 `running`）并未复现，`finalizeBeforeCommit` 与 `transitionTo("running")` 仍在同一个同步步骤中完成。
   - 对“同步 `onStart` 抛出业务错误 + 下个微任务调用 `shutdown()`”场景，减少 1 拍无意义微任务空窗反而让 `start()` 及时进入回滚并保留原始业务错误，避免被 `shutdown()` 误抢占为 `START_ABORTED`。
   - 刻意保留一层无业务含义的本地 `async` 包装与防删注释，与 Plan 2 简化维护成本的目标相悖。
2. **方案 A 的配套约束**：
   - 在 [PLAN2.md](./PLAN2.md) 中如实记录拆平回调协议带来的 1 拍微任务跳数收紧，不再笼统宣称微任务轮数与 `4b18f2d` 完全一致。
   - 保留现有两条观察者排队用例（覆盖空 Host 与同步单元在最终提交检查点的拦截），同时**新增不依赖观察者的纯公开 API 调用方用例**：
     - 异步 `onStart` 钩子 resolve 后，调用方在紧接着的 `queueMicrotask` 中触发 `ac.abort()`，验证仍处于 `starting` 并由 `finalizeBeforeCommit` 拦住回滚；
     - 显式固定方案 A 下空 Host、同步抛错及 `boot([])` 的当前可见时序，防止后续无意漂移。

### 1.2 R2-b 修复方案（联动去重）

- 将 [host.ts](../../../packages/zero/src/layer1/host.ts#L293-L315) 中的 `staticPlugins` 快照与 `boot:start` 发射统一迁入 [static_runtime.ts](https://github.com/escyezi/uniz/blob/0ca17edc2fea49fd32ebb0d4f52801fa596b2f9b9e8b2dda778e35488dcfdcb4/packages/zero/src/layer1/static_runtime.ts#L340-L360) 的 `boot()`（与 `staticRuntime.start()` 发射 `start:start` 对称）：
  - 在 `staticRuntime.boot()` 内单次调用 `assertArray(staticPlugins, "boot(staticPlugins)")`，捕获非数组或迭代器异常，在发射 `boot:start`（成功时 `pluginCount = snapshot.length`，失败时 `pluginCount = 0`）后再抛出。
  - `validateStaticPlugins` 直接接收已快照数组，不再二次复制。
  - `host.boot()` 去掉重复快照逻辑与 `void staticRuntime.dispose()`，统一经 `await staticRuntime.boot(staticPlugins)` 后发布 `stopped` / `booted` 与 `boot:end`。
- 保留行为：`boot:start` 发射前完成数组快照（观察者篡改入参数组不影响装配）、`boot:start` 与 `boot:end` 成对发射、独立调用 `staticRuntime.boot()` 与 `dynamicRuntime.mountAll()` 的数组防护不变。

### 1.3 R3 修复方案（覆盖全部三条停机路径）

- 审查报告已指出普通停机（[host.ts](../../../packages/zero/src/layer1/host.ts#L522-L540)）与启动抢占（[host.ts](../../../packages/zero/src/layer1/host.ts#L368-L387)）存在此问题；同时补充确认 **Path C（启动失败回滚期间有并发 `shutdown()` 加入，[host.ts](../../../packages/zero/src/layer1/host.ts#L404-L434)）** 同样受影响——`start:end` 携带的 `ROLLBACK_FAILED.details.failures` 与停机共享原始 `error` 引用，观察者若在 `start:end` 改写 `error.message`，随后 `settleInFlightShutdown` 构造的 `DISPOSE_FAILED` 摘要也会被改写。
- 统一时序约束（三条路径一致）：
  1. 仍处于 `"shutting_down"` 且 `inFlightShutdown` **尚未清空**时，准备停机结算结果：仅当 `inFlightShutdown !== null` 时确定结算态（`unexpectedError` 优先，其次 `failures.length > 0` 时在此处调用 `createDisposeError("shutdown()", failures)`，否则为成功）。
  2. 无人加入回滚时（`inFlightShutdown === null`），仍不创建停机 Promise、不构造 `DISPOSE_FAILED`。
  3. 随后执行 `takeInFlightShutdown()` → `phase.transitionTo("stopped")` → 各路径直接发射结束事件（抢占：`start:end` → `shutdown:end`；普通停机：`shutdown:end`；回滚加入：`start:end`）→ 按已准备好的结果调用 `resolve()` / `reject()`。
  4. 由此保证：结束事件观察者改写异常 `message` 不会影响 `DISPOSE_FAILED.message`；错误 `message` getter 在格式化期间重入 `host.shutdown()` 时，宿主仍处于 `"shutting_down"` 并返回同一在途 Promise。

---

## 2. 后续优化清单裁决（对应 `PLAN2-REVIEW.md` §3.2–§3.5）

| 批次 | 清单项 | 目标文件 | 裁决 | 约束与理由 |
| --- | --- | --- | --- | --- |
| **P0** | R3 修复 + 统一停机结果准备与结算（§3.3） | [host.ts](../../../packages/zero/src/layer1/host.ts) | **实施** | 覆盖普通停机、启动抢占、回滚加入三条路径；保留 `throw undefined` 的失败语义与各路径直接事件编排，不引入回调协议 |
| **P0** | R2-b 修复 + 静态插件数组单次防御性复制（§3.4） | [host.ts](../../../packages/zero/src/layer1/host.ts)、[static_runtime.ts](https://github.com/escyezi/uniz/blob/0ca17edc2fea49fd32ebb0d4f52801fa596b2f9b9e8b2dda778e35488dcfdcb4/packages/zero/src/layer1/static_runtime.ts) | **实施** | 一并消除二次拷贝与迭代器抛错同步收敛不一致 |
| **P0** | R1 / R2-a 基线对齐与测试补齐 | [PLAN2.md](./PLAN2.md)、测试套件 | **实施** | 明示方案 A 微任务跳数变化，补充异步钩子调用方取消测试与 R2/R3 专项回归测试 |
| **P1** | 精简 `StaticStartOutcome` 与 `host.start` 失败分支（§3.2） | [static_runtime.ts](https://github.com/escyezi/uniz/blob/0ca17edc2fea49fd32ebb0d4f52801fa596b2f9b9e8b2dda778e35488dcfdcb4/packages/zero/src/layer1/static_runtime.ts)、[host.ts](../../../packages/zero/src/layer1/host.ts) | **实施** | `StaticStartOutcome` 仅保留 `{ ok: true } \| { ok: false; error: unknown }`，移除无调用方读取的 `hookThrew`/`hookError` 及 `host.ts` 的 `execThrew`/`execThrowError`；保留 `resolveUnitError(hookThrew, hookError)` 区分未抛错与 `throw undefined` |
| **P1** | 移除 `shutdownInterrupted` 重复标志（§3.2） | [start_cancellation.ts](../../../packages/zero/src/layer1/start_cancellation.ts) | **实施** | 以 `shutdownAbortError !== null` 判定停机抢占；先写入 `shutdownAbortError` 再触发中止，保持同步监听器可观测与最终错误缓存 |
| **P1** | 简化错误构造与解绑复用（§3.2） | [start_cancellation.ts](../../../packages/zero/src/layer1/start_cancellation.ts) | **实施** | 抽出停机中断错误构造辅助；简化 `buildSignalAbortError` 中恒等冗余的 `Object.is` 分支（直接 `hookThrew ? hookError : reasonResult.ok ? reasonResult.reason : undefined`，保留 `hasCause`）；`interruptByShutdown()` 保存 `controller` 后复用 `dispose()` 再中止 |
| **P1** | `startUnitCount` 按需统计（§3.2） | [static_runtime.ts](https://github.com/escyezi/uniz/blob/0ca17edc2fea49fd32ebb0d4f52801fa596b2f9b9e8b2dda778e35488dcfdcb4/packages/zero/src/layer1/static_runtime.ts) | **实施** | 计数遍历放入 `if (emit)`；不影响 `enteredStopEntries` 记录与被动排空单元的逆序清理 |
| **P2** | 移除重复类型 `ValidatedHostOptions`（§3.4） | [observer.ts](../../../packages/zero/src/layer1/observer.ts) | **实施** | 零外部引用且与 `HostOptions` 字段完全一致，兼容 `exactOptionalPropertyTypes`；保留单次属性读取与回调快照 |
| **P2** | 提取 `runPreflight` 与 `runSyncMutation` 共同守卫（§3.4） | [phase.ts](../../../packages/zero/src/layer1/phase.ts) | **实施** | 提取内部 `assertCanEnter`，保持 `observer > phase > syncBusy` 优先级不变；保留 `runSyncRead` 嵌套只读与 `prevBusy` 恢复 |
| **跳过** | 简化 `freezeDisposeFailure` 双静态分支（§3.4） | [errors.ts](../../../packages/zero/src/layer1/errors.ts#L176-L178) | **明确跳过** | `StaticStopFailure \| StaticDisposeFailure` 在严格 TS 下不会把 `{ stage: "stop" \| "static", ... }` 自动分配回两个判别成员；强行去三元需在内部重做 `stage` 收窄、使用 `as` 断言或变更公开联合类型，收益过低 |
| **P3** | 按行为拆分启动测试文件（§3.5） | [host_start_test.ts](../../../packages/zero/test/layer1/host_start_test.ts) | **实施** | 当前文件已 1,952 行，在代码与核心回归验收通过后按正常启动、外部取消、失败回滚、并发停机/校验拆分为独立测试文件，不删减断言 |

### 明确保持不变的既有取舍

- 延续 [PLAN2.md](./PLAN2.md#L26-L30) 的三项保留决定：`planner.ts` 独立唯一性校验、`static_runtime.ts` 两段外层逆序清理循环、`dynamic_runtime.ts` 内部 `busy` 防重入守卫。
- 延续零运行时依赖、Web 标准优先（原生 `AbortSignal.any` 与 `Promise.withResolvers`）、Sheriff 分层边界（`layer0` ← `layer1` ← `layer2`）及 `oxlint import/no-cycle` 零循环约束。

---

## 3. 分批实施清单

按低风险、可独立回归的顺序分三批落地，每批完成后跑受影响的专项测试。

### 批次 A：P0 行为修复与停机结算统一

- [x] 在 [host.ts](../../../packages/zero/src/layer1/host.ts) 中抽离停机结算准备与结算辅助，使普通停机、启动抢占、回滚并发加入三条路径均在 `shutting_down` 且尚未清空 `inFlightShutdown` 时预构造停机错误，事件之后结算 Promise（修复 R3 + 完成 §3.3）。
- [x] 将 `staticPlugins` 单次 `assertArray` 快照与 `boot:start` 发射收口到 [static_runtime.ts](https://github.com/escyezi/uniz/blob/0ca17edc2fea49fd32ebb0d4f52801fa596b2f9b9e8b2dda778e35488dcfdcb4/packages/zero/src/layer1/static_runtime.ts) 的 `boot()`，精简 [host.ts](../../../packages/zero/src/layer1/host.ts) 的 `boot()`（修复 R2-b + 完成 §3.4 数组单次复制）。
- [x] 在 [host_shutdown_test.ts](../../../packages/zero/test/layer1/host_shutdown_test.ts) 补充 R3 回归用例：
  - 普通停机、启动抢占、回滚加入三种路径下，结束事件观察者篡改 `error.message` 均不影响最终 `DISPOSE_FAILED.message`，且保留原始 `cause` 引用与并发 Promise 同一性；
  - 错误对象 `message` getter 内重入 `host.shutdown()` 时宿主处于 `shutting_down` 并返回同一在途 Promise。
- [x] 在 [host_boot_test.ts](../../../packages/zero/test/layer1/host_boot_test.ts) 与 [observer_test.ts](../../../packages/zero/test/layer1/observer_test.ts) 补充 R2 回归用例：
  - 正常 `boot([])` 与同步插件装配在方案 A 下的可见时点、`inspect()` 原子性与单次数组迭代验证；
  - 抛错 `Symbol.iterator` 数组与已撤销 `Proxy` 调用 `boot(list)` 返回当下仍为 `booting`，随后异步转 `stopped` 并发 `boot:end`（保留原始错误与 `boot:start` 配对）。
- [x] 在 [host_start_abort_test.ts](../../../packages/zero/test/layer1/host_start_abort_test.ts) 与 [host_start_shutdown_test.ts](../../../packages/zero/test/layer1/host_start_shutdown_test.ts) 补充 R1 方案 A 回归用例：
  - 保留两条观察者排队用例；
  - 新增纯公开 API、无观察者的异步 `onStart` 钩子调用方微任务取消用例（直接返回 deferred Promise，经实测在 `static:start:end { ok: true }` 之后命中 `finalizeBeforeCommit(true)`）；
  - 显式固定空 Host 与同步 `onStart` 抛错在方案 A 下的微任务行为。

### 批次 B：P1 启动取消精简与 P2 局部去重

- [x] 精简 [static_runtime.ts](https://github.com/escyezi/uniz/blob/0ca17edc2fea49fd32ebb0d4f52801fa596b2f9b9e8b2dda778e35488dcfdcb4/packages/zero/src/layer1/static_runtime.ts) 的 `StaticStartOutcome` 与 [host.ts](../../../packages/zero/src/layer1/host.ts) 的 `start()` 错误捕获分支，同步更新 [static_runtime_test.ts](https://github.com/escyezi/uniz/blob/0ca17edc2fea49fd32ebb0d4f52801fa596b2f9b9e8b2dda778e35488dcfdcb4/packages/zero/test/layer1/static_runtime_test.ts) 返回值断言。
- [x] 精简 [start_cancellation.ts](../../../packages/zero/src/layer1/start_cancellation.ts)：移除 `shutdownInterrupted`、抽出停机错误构造、简化 `buildSignalAbortError`、`interruptByShutdown()` 复用 `dispose()`，并补充同步监听器可观测性断言。
- [x] 将 [static_runtime.ts](https://github.com/escyezi/uniz/blob/0ca17edc2fea49fd32ebb0d4f52801fa596b2f9b9e8b2dda778e35488dcfdcb4/packages/zero/src/layer1/static_runtime.ts) 中 `startUnitCount` 的计数遍历放入 `if (emit)`。
- [x] 在 [observer.ts](../../../packages/zero/src/layer1/observer.ts) 中移除 `ValidatedHostOptions`，直接复用 `HostOptions`。
- [x] 在 [phase.ts](../../../packages/zero/src/layer1/phase.ts) 中提取 `assertCanEnter` 与模块级 `isSyncMutationPhase` 供 `runPreflight` 与 `runSyncMutation` 复用。

### 批次 C：P3 测试拆分与文档收口

- [x] 将原 `host_start_test.ts` 按行为拆分为 [host_start_test.ts](../../../packages/zero/test/layer1/host_start_test.ts)（10 用例）、[host_start_rollback_test.ts](../../../packages/zero/test/layer1/host_start_rollback_test.ts)（2 用例）、[host_start_abort_test.ts](../../../packages/zero/test/layer1/host_start_abort_test.ts)（17 用例）与 [host_start_shutdown_test.ts](../../../packages/zero/test/layer1/host_start_shutdown_test.ts)（10 用例），保留全部断言并仅在 [test_helpers.ts](../../../packages/zero/test/layer1/test_helpers.ts) 共享通用断言与异步测试工具。
- [x] 更新 [PLAN2.md](./PLAN2.md)、[PLAN2-REVIEW.md](./PLAN2-REVIEW.md) 与 [PLAN.md](./PLAN.md)：保留初次审查基线，补充方案 A 时序说明与整改复审验证结果。

---

## 4. 验收标准与检查命令

全部批次完成后，在 `uniz` 根目录执行以下检查并记录结果：

```sh
bun test ./packages/zero/test/layer1
bun test ./packages/zero/test/verification
bun run lint
bun run test
git diff --check
```

并在 `packages/zero` 目录执行严格 TypeScript 声明与类型检查：

```sh
bun x --no-install tsc --ignoreConfig --noEmit --declaration --strict \
  --exactOptionalPropertyTypes --noUncheckedIndexedAccess \
  --noPropertyAccessFromIndexSignature --isolatedDeclarations \
  --target ESNext --module Preserve --moduleResolution Bundler \
  --allowImportingTsExtensions --verbatimModuleSyntax --lib ESNext,WebWorker src/index.ts
```

**完成条件**
- [x] 上述 6 项检查全部通过，零新增运行时依赖与循环导入。
- [x] R3（含普通停机、启动抢占、回滚加入三条路径）与 R2-b（含抛错 `Symbol.iterator` 与已撤销 `Proxy`）均有公开 API 回归测试覆盖并通过。
- [x] R1 / R2-a 的方案 A 决策已在 [PLAN2.md](./PLAN2.md) 如实说明，且同时具备观察者排队与纯公开 API 异步钩子调用方排队两类测试覆盖。
- [x] `PLAN2-REVIEW.md` 保留初次审查记录，并附整改复审结论；本文档各实施项状态更新完毕。
