# Review 记录：`@escyezi/zero` Host 原生应用生命周期（`onStart` / `onStop` / `host.start()`）

对应设计计划：[PLAN.md](./PLAN.md)  
审查基线：工作区已暂存、未提交的变更（35 files，+4780 / −1228）  
日期：2026-12-20  
状态：已完成（`M-01`、`T-01` ~ `T-02`、`D-01` ~ `D-03`、`R-01` ~ `R-02` 均已收口并验收通过；`R-03` 保留）

---

## 1. 审查范围与基线结论

### 1.1 审查范围
- 生产代码：
  - Layer 0：[context.ts](../../../packages/zero/src/layer0/context.ts)、[index.ts](../../../packages/zero/src/layer0/index.ts)
  - Layer 1：[phase.ts](../../../packages/zero/src/layer1/phase.ts)、[host.ts](../../../packages/zero/src/layer1/host.ts)、[static_runtime.ts](https://github.com/escyezi/uniz/blob/4b18f2db1eb78e9a70e2fc4c2975c22aa3573c6f0ee11c2dddd58aa8c616eba2/packages/zero/src/layer1/static_runtime.ts)、[dynamic_runtime.ts](https://github.com/escyezi/uniz/blob/4b18f2db1eb78e9a70e2fc4c2975c22aa3573c6f0ee11c2dddd58aa8c616eba2/packages/zero/src/layer1/dynamic_runtime.ts)、[scope.ts](../../../packages/zero/src/layer1/scope.ts)、[validate.ts](../../../packages/zero/src/layer1/validate.ts)、[errors.ts](../../../packages/zero/src/layer1/errors.ts)、[observer.ts](../../../packages/zero/src/layer1/observer.ts)、[index.ts](../../../packages/zero/src/layer1/index.ts)
- 契约文档：[layer0/README.md](../../../packages/zero/src/layer0/README.md)、[layer1/README.md](../../../packages/zero/src/layer1/README.md)、[zero-layer2/PLAN.md](../zero-layer2/PLAN.md)（由 `README.md` 改名）
- 测试：新增 [host_start_test.ts](../../../packages/zero/test/layer1/host_start_test.ts)，以及 `test/layer0`、`test/layer1` 下既有单测和 `test/verification/`（`state_machine` / `async_interleaving` / `graph` / `gc`）的同步修改

### 1.2 审查基线与修复后验收
| 检查项 | 命令 / 选项 | 审查前基线 | 修复后验收 |
| --- | --- | --- | --- |
| 格式化 / 类型 / 架构 / 环路 Lint / 死代码 | `bun run lint` | 通过（67 files 已格式化；`bun check` src 36 & test 67 无类型错误；`sheriff verify` 0 issues；`oxlint` 99 rules；`knip-bun --production` 全绿） | 通过（67 files 已格式化；`bun check` src 36 & test 67 无类型错误；`sheriff verify` 0 issues；`oxlint` 99 rules；`knip-bun --production` 全绿） |
| 全量测试套件 | `bun run test` | 通过（196 pass / 0 fail / 25 files，266,324 expect） | 通过（196 pass / 0 fail / 25 files，266,364 expect） |
| 严格 TS 选项检查 | `(cd packages/zero && bun x tsc --ignoreConfig --noEmit --declaration --strict --exactOptionalPropertyTypes --noUncheckedIndexedAccess --noPropertyAccessFromIndexSignature --isolatedDeclarations --target ESNext --module Preserve --moduleResolution Bundler --allowImportingTsExtensions --verbatimModuleSyntax --lib ESNext,WebWorker src/index.ts)` | `src/index.ts` **0 报错** | `src/index.ts` **0 报错** |
| Layer 0 / 1 覆盖率（全量套件） | `(cd packages/zero && bun test --coverage)` | `static_runtime.ts`、`scope.ts`、`dynamic_runtime.ts` 100% Lines；`host.ts` 95.37%、`phase.ts` 95.53%、`validate.ts` 97.82% Lines，未覆盖分支见 `T-02` | `static_runtime.ts`、`scope.ts`、`dynamic_runtime.ts` 100% Lines；`host.ts` 升至 **96.97%** Lines（`postMicrotaskSignalError` 已覆盖）；`errors.ts` 99.12%、`phase.ts` 95.53%、`validate.ts` 97.82% Lines（余下为防御性回退分支） |
| 下游消费方影响 | `grep "@escyezi/zero"`（`packages/zero` 以外） | 无下游消费方，`boot()` 结束后停在 `"booted"` 不影响下游 | 无下游消费方 |

### 1.3 总体结论
实现与 [PLAN.md](./PLAN.md) 基本一致：
- 7 态 `HostPhase`、9 × 11 方法可用性矩阵、3 段停机（`onStop` → 动态卸载 → 静态 `onDispose`）均按计划落地；
- `start()` 失败回滚、被 `shutdown()` 打断时的单控制流协作、惰性创建 `inFlightShutdown` 均已实现；
- `START_ABORTED` 三级错误归因、`AbortSignal` 品牌校验、零外部依赖与 Sheriff 分层门禁均满足要求。

本次审查发现：
- **1 项 Medium 级契约偏差**：打断场景下，事件中的错误与 `start()` 拒绝的错误不是同一对象；
- **2 组 Low 级测试盲点**；
- **3 组 Low 级文档问题**：改名后链接失效、计划与实际文件名不符、一处语义未说明；
- **3 项可选精简建议**。

PLAN 中认可的取舍不计入问题，例如 `onStart` 一直不结束会让 `shutdown()` 一直挂起、在钩子内 `await host.shutdown()` 会死锁。

---

## 2. 问题与改进清单总览

| 编号 | 级别 | 类别 | 位置 | 摘要 | 状态 |
| --- | --- | --- | --- | --- | --- |
| **M-01** | **Medium** | 契约一致性 | [host.ts#L397-L472](../../../packages/zero/src/layer1/host.ts#L397-L472) | 被 `shutdown()` 打断且在途 `onStart` 抛出独立错误时，`buildShutdownAbortError(true, hookError)` 被调用两次，`static:start:end.error` 与 `start()` 的拒绝值 / `start:end.error` 不是同一对象，违反 PLAN 3.3 第 1 条“同一对象、单一构造源”的约定 | 已完成 |
| **T-01** | **Low** | 测试盲点 | [host_start_test.ts#L739-L789](../../../packages/zero/test/layer1/host_start_test.ts#L739-L789) | 打断场景的第 2、3 种用例只断言 `cause`，没有断言 `static:start:end.error === start()` 的拒绝值，所以 `M-01` 没被发现 | 已完成 |
| **T-02** | **Low** | 覆盖率 / DoD | [host.ts#L410-L427](../../../packages/zero/src/layer1/host.ts#L410-L427)、[phase.ts](../../../packages/zero/src/layer1/phase.ts) | 新增的 `postMicrotaskSignalError` 分支（`staticRuntime.start` 返回成功后、继续执行前的微任务间隙里外部 signal 中止）未被覆盖；`phase.ts` 还有若干从 `Host` 无法触发的防御分支未覆盖。PLAN 第 6 节 DoD 第 3 条要求“新增分支全覆盖”，目前未完全满足 | 已完成（已补 `postMicrotaskSignalError` 用例；其余为防御性回退分支） |
| **D-01** | **Low** | 文档链接失效 | `doc/plan/zero-layer2/*.md` | `README.md` 改名为 `PLAN.md` 后，8 份 step / review 文档中指向 `./README.md` 和 `doc/plan/zero-layer2/README.md` 的链接 / 路径全部失效 | 已完成 |
| **D-02** | **Low** | 计划与实际不符 | [PLAN.md#L341](./PLAN.md) | 4.2 节写的待删文件名是 `step4-lifecycle-option-a-host.md` / `step4-lifecycle-option-b-app.md`，实际删除的是 `lifecycle-option-a-host.md` / `lifecycle-option-b-app.md`；`zero-layer2/README.md → PLAN.md` 的改名也没有记录在 4.2 节 | 已完成 |
| **D-03** | **Low** | 语义未说明 | [layer1/README.md](../../../packages/zero/src/layer1/README.md) | `onStart` 先抛业务错误、`shutdown()` 又在 `runStart` 继续执行前的微任务间隙进来时：`static:start:end` 报原始错误，`start()` 却按优先级 1 报 `START_ABORTED`（`cause` 是那个原始错误）。行为符合“`shutdown()` 抢占优先”，但 README 没有说明 | 已完成（同步补充回归用例） |
| **R-01** | 建议 | 精简 / 去重 | [scope.ts#L375-L449](../../../packages/zero/src/layer1/scope.ts#L375-L449)、[errors.ts#L20-L66](../../../packages/zero/src/layer1/errors.ts#L20-L66)、[errors.ts#L156-L210](../../../packages/zero/src/layer1/errors.ts#L156-L210) | `runAsyncStopHooks` 与 `runAsyncDisposeHooks`、`StaticStopFailure` 与 `StaticDisposeFailure`、`freezeDisposeFailure` 的 `stop` 与 `static` 分支几乎逐行相同，可按 `stage` 参数合并 | 已完成 |
| **R-02** | 建议 | 可读性 | [phase.ts#L53-L117](../../../packages/zero/src/layer1/phase.ts#L53-L117)、[phase.ts#L561-L585](../../../packages/zero/src/layer1/phase.ts#L561-L585) | `StartHandlers` 有 7 个回调；另外 `runShutdown` 会把 `teardown` / `onStopped` 闭包塞进 `ActiveStartSession`，再由 `runStart` 执行，控制流要跨两个函数才能看懂 | 已完成（补充 `ActiveStartSession` 协作注释） |
| **R-03** | 建议 | 变更范围 | [validate.ts](../../../packages/zero/src/layer1/validate.ts)、[observer.ts](../../../packages/zero/src/layer1/observer.ts) | `record.kind` → `record["kind"]` 等写法调整不在 PLAN 清单内，作用是让严格 TS 检查（`noPropertyAccessFromIndexSignature`）通过，可以保留 | 已保留 |

---

## 3. 问题详情与修复建议

### M-01：事件中的错误与 `start()` 拒绝的错误不是同一对象

**现象**

[host.ts](../../../packages/zero/src/layer1/host.ts) 有两处调用 `buildShutdownAbortError(...)`：
- `staticRuntime.start` 的 `resolveError` 回调（第 397-399 行），结果作为 `static:start:end.error` 发射；
- `runStart` 打断分支调用的 `resolveShutdownAbortError`（第 471-472 行），结果用作 `start()` 的拒绝值和 `start:end.error`。

钩子没有抛错时，两处都返回缓存的 `shutdownAbortError`，是同一对象。但只要 `hookThrew === true`，且 `hookError` 不是 `shutdownAbortError` 本身，每次调用都会 `new` 一个新的 `ZeroError("START_ABORTED", ..., { cause: hookError })`，两边就不再是同一对象。

**复现**

```ts
const events: HostEvent[] = [];
const host = createHost({ onEvent: (e) => events.push(e) });
const gate = createDeferred();
await host.boot([defineStaticPlugin("p", (b) => b.run("u", { execute: (ctx) => {
  ctx.onStart(async () => { await gate.promise; throw new Error("boom"); });
}}))]);
const s = host.start().catch((e) => e);
const d = host.shutdown();
gate.resolve();
const err = await s; await d;
// 实测：static:start:end.error === err → false；start:end.error === err → true
```

**影响**

PLAN 3.3 第 1 条明确要求：`static:start:end` 的 `error` 与按优先级 1/2/3 归一化后的 `startAbortResult` 是**同一对象**。按对象关联事件与 Promise 结果的观察方（例如用 `WeakMap` 做追踪）会因此出错。优先级 2（外部 signal 中止）的路径直接复用 `outcome.error`，没有这个问题。

**修复建议**

在 `resolveError` 里缓存优先级 1 的结果，`resolveShutdownAbortError` 优先复用：

```ts
let shutdownAbortResult: ZeroError<"START_ABORTED"> | undefined;
// resolveError 内：
if (controls.isShutdownInterrupted()) {
  shutdownAbortResult = buildShutdownAbortError(hookThrew, hookError);
  return shutdownAbortResult;
}
// resolveShutdownAbortError：
resolveShutdownAbortError: () =>
  shutdownAbortResult ?? buildShutdownAbortError(lastHookThrew, lastHookError),
```

修复后，`D-03` 描述的场景仍会回退到 `buildShutdownAbortError(lastHookThrew, lastHookError)`，因为那时 `resolveError` 走的是优先级 3。这与该场景的现有语义一致。

### T-01：缺少打断场景下的对象相同性断言

在 [host_start_test.ts](../../../packages/zero/test/layer1/host_start_test.ts) 的 “handles host.shutdown({ signal }) interrupting starting” 用例中，为第 2 种（在途钩子抛出独立错误，含 `throw undefined`）和第 3 种（同步 `onStart` 内先调 `host.shutdown()` 再抛错）场景补充：

- 收集 `onEvent`；
- 断言 `static:start:end` 的 `error` 与 `start()` 拒绝值、`start:end.error` 三者 `toBe` 同一对象。

建议先补测试并确认它失败，再落地 `M-01`（TDD）。

### T-02：新增分支覆盖缺口

全量套件覆盖率中，与本次变更相关的未覆盖分支如下：

| 文件 | 分支 | 性质 | 建议 |
| --- | --- | --- | --- |
| `host.ts` L410-L427 | `postMicrotaskSignalError`：`staticRuntime.start` 返回成功后，外部 `options.signal` 在 `runStart` 继续执行前的微任务间隙里中止 | **真实可达** | 补用例：同步 `onStart` 内 `queueMicrotask(() => controller.abort())`，断言走回滚路径，`start()` 报 `START_ABORTED(reason: "signal")` |
| `host.ts` L330-L344 | `buildSignalAbortError` 中读取 `reason` 失败（`reasonResult.ok === false`）的分支 | 防御分支 | 可用 `Object.defineProperty` 遮蔽原型 getter 来覆盖，或接受未覆盖 |
| `phase.ts` L359-L361、L428-L431 | `handlers.execute` / `handlers.rollback` 抛错 | `Host` 的实现不会抛错，从 `Host` 无法触发 | 在 `phase_test.ts` 中用 stub handler 覆盖，或评估后删除 |
| `phase.ts` L572-L573、L581 | 打断分支中 `transitionTo` 抛错、`interrupt` 抛错 | `onPhaseChange` 内的 `emit` 已隔离异常，从 `Host` 无法触发 | 同上 |
| `validate.ts` L233、L243-L246、L264 | 运行时缺少 `AbortSignal.prototype` getter 时的回退分支、`removeEventListener` 抛错 | 与运行环境相关的防御分支 | 可接受，建议在 PLAN DoD 中注明例外 |

### D-01：`zero-layer2/README.md` 改名后的失效链接

以下文件需要把 `./README.md` 改为 `./PLAN.md`（文中路径文本 `doc/plan/zero-layer2/README.md` 同步修改）：

- `step1-scoped.md`、`step1-scoped-review.md`、`step1-scoped-review2.md`、`step1-scoped-review3.md`（第 3 行，review3 还有第 18 行）
- `step2-pipeline.md`（第 3、382 行）、`step2-pipeline-review.md`（第 3、17 行）
- `step3-event-bus.md`（第 3、69 行）、`step3-event-bus-review.md`（第 3、18、44、89、105 行）

注意：同一批文件中指向 `packages/zero/src/layer2/README.md` 的链接没有失效，不要误改。

### D-02：PLAN 4.2 节文件名与实际不符

把 [PLAN.md](./PLAN.md) 4.2 节表格最后一行的文件名改为 `lifecycle-option-a-host.md`、`lifecycle-option-b-app.md`，并新增一行记录 `doc/plan/zero-layer2/README.md` → `PLAN.md` 的改名，以及 `D-01` 的链接同步。

### D-03：补充微任务间隙下的错误归因说明

在 [layer1/README.md](../../../packages/zero/src/layer1/README.md) 的 `start()` 中断契约段落中补充一句：如果 `onStart` 已经因业务错误失败，而 `shutdown()` 在 `start()` 收敛到回滚之前抢先进入，仍按优先级 1 收敛——`start()` 报 `START_ABORTED`，原始错误放在 `cause` 中；而已发射的 `static:start:end` 保留原始错误，反映的是事件发生时的状态。

### R-01：合并重复的静态钩子执行与失败结构（可选）

- 合并 `runAsyncStopHooks` / `runAsyncDisposeHooks` 为一个函数，例如 `runAsyncUnitHooks(stage: "stop" | "static", hooks, unit, invoke)`；
- 用一个泛型类型（例如 `StaticHookFailure<S extends "stop" | "static">`）派生 `StaticStopFailure` / `StaticDisposeFailure`，对外导出的类型名保持不变；
- 合并 `freezeDisposeFailure` 中的 `stop` / `static` 分支。

预计减少约 60 行重复代码，对外类型契约不变。

### R-02：降低 `phase.ts` 启动协调的阅读成本（可选）

当前设计是为满足 PLAN 3.3 第 4 条“单控制流协作”，暂不建议重构。建议在 `ActiveStartSession` 上方补一段说明：`runShutdown` 在 `"starting"` 态只做同步登记和中止信号触发，实际 3 段停机交给 `runStart` 所在的异步链执行，两个 Promise 都在切到 `"stopped"` 后结算。

---

## 4. 收口清单

- [x] **T-01 → M-01**：先补对象相同性断言并确认失败，再在 `host.ts` 缓存优先级 1 的结果，使三处错误对象一致
- [x] **T-02**：补 `postMicrotaskSignalError` 回归用例；其余 `phase.ts` / `validate.ts` 未覆盖行均为防御性回退分支，保持现状
- [x] **D-01**：同步 `doc/plan/zero-layer2/` 下全部 8 份文档中指向 `./README.md` / `doc/plan/zero-layer2/README.md` 的链接为 `./PLAN.md`
- [x] **D-02**：修正 PLAN 4.2 节的文件名，补记改名与链接同步
- [x] **D-03**：在 `layer1/README.md` 补充微任务间隙下的错误归因说明，并补充对应回归测试
- [x] **R-01 / R-02**：合并重复钩子执行逻辑与静态失败结构，补充 `ActiveStartSession` 单控制流协作注释
- [x] 收口后重新执行 `bun run lint`、`bun run test`、严格 TS 检查和覆盖率，并更新本文档状态
