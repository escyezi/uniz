# Layer 1 Plan 2 独立审查报告

**结论　建议保留三个批次的设计，暂缓确认行为完全兼容。** [Plan 2](./PLAN2.md#L9-L12) 将事件顺序、快照可见性与 Promise 引用语义列为不变项。新套件 231 项全部通过，但将原版启动测试原样接到当前实现后，12 项中有 1 项失败。最重要的差异是调用者在 `start()` 返回后排入的取消请求可能赶不上启动提交。建议先处理 R1，再确认 [完成清单](./PLAN2.md#L267-L270)。

## 1. 范围与基线

初次审查以 `4b18f2d` 上当时的 **Git 暂存区** 为对照，包含回调 `this` 隔离、快照修复以及要求原生 `AbortSignal.any` 的前置决策。审查对象是当时工作区的完整实现，包括 `PLAN2.md`、`start_cancellation.ts` 和 `start_cancellation_test.ts`。下文“暂存版”均指这份历史基线。R1 的原始调用顺序也可从 `4b18f2d:packages/zero/test/layer1/host_start_test.ts` 查阅。

| 发现 | 优先级 | 影响 | 建议 |
| --- | --- | --- | --- |
| R1 启动提交提前，旧取消用例失效 | P2 | 调用方可观察到成功启动、回滚或停机抢占之间的差异 | 恢复原调用方测试，明确并保持提交边界 |
| R2 装配完成与失败的可见时点提前 | P3 | 相同调用顺序下，快照和 `shutdown()` 结果变化 | 对齐原有完成时点，或明确记录兼容性取舍 |
| R3 停机错误在结束事件之后构造 | P3 | 结束观察者可改写聚合错误摘要，错误格式化期间的重入结果也发生变化 | 在结束事件前构造错误，事件后再结算 Promise |

## 2. 发现与复现

### R1　启动提交提前，原调用方的取消和抢占窗口缩短

[Host 启动路径](../../../packages/zero/src/layer1/host.ts#L349-L395) 直接等待 `staticRuntime.start()`，去掉了原 `phase.runStart()` 等待异步 `handlers.execute()` 的一层延续。没有待执行的钩子时，Host 提交 `running` 的微任务已在 `start()` 返回前入队。调用者紧接着排入的微任务会在提交后执行。

在 `uniz` 根目录使用 Bun 运行以下独立示例。它不依赖观察者、计时器或内部模块。

```ts
import { createHost } from "./packages/zero/src/index.ts";

const host = createHost();
await host.boot([]);
const ac = new AbortController();
const start = host.start({ signal: ac.signal });
queueMicrotask(() => {
  console.log("phase at abort", host.phase());
  ac.abort("cancel");
});
console.log(await start.then(() => "resolved", e => e.code), host.phase());
await host.shutdown();
```

| 相同的公开调用序列 | 暂存版 | Plan 2 工作区 |
| --- | --- | --- |
| 空 Host，`start()` 返回后排一个微任务取消 | 取消时 `starting`，拒绝 `START_ABORTED`，回滚至 `stopped` | 取消时 `running`，启动成功，仍在 `running` |
| 一个同步 `onStart` 和 `onStop`，调用方嵌套两次 `queueMicrotask` 后取消 | 执行 `onStop` 回滚，拒绝 `START_ABORTED` | 已进入 `running`，未触发回滚 |
| 空 Host，`start()` 返回后排一个微任务调用 `shutdown()` | 抢占启动，`start()` 拒绝 `START_ABORTED` | 先发成功的 `start:end`，随后从 `running` 正常停机 |
| `onStart` 同步抛出业务错误，调用方在下一个微任务停机 | 停机抢占，启动拒绝 `START_ABORTED`，`cause` 为业务错误 | 已进入回滚，停机加入回滚，启动拒绝原业务错误 |

**为什么现有测试能通过。** 暂存版 `host_start_test.ts` 第 698–704、765–775 行由调用者在 `start()` 返回后排队。当前[空 Host 用例](../../../packages/zero/test/layer1/host_start_test.ts#L815-L853)和[已进入单元用例](../../../packages/zero/test/layer1/host_start_test.ts#L856-L919)改在 `start:start` 和 `static:start:end` 观察者内部排队，取消任务更早进入队列。它们能验证提交前最后一次检查，无法覆盖原调用顺序。原测试组在首个场景失败，表中其余场景由单独的对照脚本验证。

**判断与处理。** [生命周期契约](../../../packages/zero/src/layer1/README.md#L161-L171) 按实际阶段定义取消和抢占，未规定固定的微任务轮数。本次没有复现“中止时仍处于 `starting` 却提交成功”的旧缺陷。这里的兼容性证据来自原有回归测试、同一调用方代码的结果变化，以及 [Plan 2 对原场景覆盖的承诺](./PLAN2.md#L99-L107)。

建议保留两条新的观察者用例，并恢复两条原始调用方用例。若沿用完全兼容目标，在最终提交判断**之前**恢复等价的异步边界，保持失败主错误锁定、信号解绑与抢占归因。最终信号复检到 `transitionTo("running")` 之间仍须同步完成。若明确接受更早完成启动，应在计划与回归用例中记录新语义及受影响的调用者。

### R2　装配完成与失败的可见时点提前

[Host.boot](../../../packages/zero/src/layer1/host.ts#L287-L329) 收回原 `runBoot` 的编排后，同步结果与快照错误的发布时点也改变了。两组对照均使用公开 API。

| 调用顺序 | 暂存版 | Plan 2 工作区 |
| --- | --- | --- |
| `const p = host.boot([])`，再 `await Promise.resolve()`，读取 `phase()` 并调用 `shutdown()` | `booting`，停机拒绝 `INVALID_PHASE` | `booted`，停机成功 |
| 在数组上定义抛错的 `Symbol.iterator`，调用 `boot(list)` 后立即读 `phase()` | `booting`，随后进入 `stopped` | 返回时已经是 `stopped`，失败的 `boot:end` 已同步发出 |

两版的 `boot()` 都返回 Promise，快照在实际 `booting` 阶段也都隐藏静态数据。差异在于阶段切换相对于调用方代码的时点。建议用公开测试分别固定正常装配和输入快照失败的可见时点。若保留旧行为，可用本地异步装配函数承接快照、装配和动态运行时创建，由 `boot()` 等待其结果后发布终态。无需恢复通用回调协议。

### R3　`shutdown:end` 观察者能影响最终 `DISPOSE_FAILED` 摘要

[普通停机](../../../packages/zero/src/layer1/host.ts#L525-L540) 和[启动抢占](../../../packages/zero/src/layer1/host.ts#L369-L387) 都在终态事件发出后才调用 [settleInFlightShutdown](../../../packages/zero/src/layer1/host.ts#L206-L221)。该函数此时才通过 [createDisposeError](../../../packages/zero/src/layer1/errors.ts#L287-L302) 读取原始异常的 `message`。事件记录与数组已冻结，异常本身仍按引用传递。

复现时让静态 `onDispose` 抛出 `new Error("original")`，在 `shutdown:end` 观察者里把 `event.failures[0].error.message` 改为 `"changed"`。暂存版最终 `DISPOSE_FAILED.message` 包含 `original`，当前版包含 `changed`。两版都保留了原错误引用。另将 `message` 定义为会再次调用 `host.shutdown()` 的 getter，暂存版在 `shutting_down` 读取并返回同一在途 Promise，当前版在 `stopped` 读取并返回一个新的已成功 Promise。

建议在 `shutting_down` 阶段、取走共享对象之前确定拒绝值，保持 `stopped` 与结束事件之后再结算 Promise。回滚路径仍只在有人加入时为停机构造错误。回归测试同时检查摘要、原始 `cause` 引用、并发 Promise 同一性和结束事件顺序。无需深冻用户异常。

## 3. 设计取舍与可维护性

- **批次 1**　取消桥接、优先级和错误归因集中在 [start_cancellation.ts](../../../packages/zero/src/layer1/start_cancellation.ts)。保留原生信号要求符合已确认的运行时基线。建议保留信号传播、合成事件和 `throw undefined` 测试，并补回 R1 的调用方场景。
- **批次 2**　单个 deferred、纯数据启动会话和 [七态转换表](../../../packages/zero/src/layer1/phase.ts#L75-L83) 降低了跨模块阅读成本。原 `host.ts` 与 `phase.ts` 共 1,203 行，现加上取消模块共 1,032 行，净减 171 行。保留直接编排，优先解决 R1–R3 的行为差异。
- **批次 3**　同引用优先的重复服务诊断、撤销槽位置空、已进入单元逆序停机均有对应验证。[新增 GC 测试](../../../packages/zero/test/verification/gc/gc_leak_test.ts#L624-L660) 覆盖失败注册和动态卸载。合并内部 `halting` 后，停机范围仍由 `enteredStopEntries` 决定，公开 Host 的 `running` 仍只表示启动成功。保留 planner 独立校验、两段清理循环和动态重入守卫的取舍合理。

### 3.1 后续优化清单

以下建议均待实施。先用第 2 节的调用顺序固定 R1–R3 的预期行为，再分批精简。表中的 P0–P3 表示实施顺序，第 1 节的发现评级保持不变。

| 顺序 | 工作项 | 风险 | 验收重点 |
| --- | --- | --- | --- |
| P0 | 明确 R1、R2 的时序取舍，修复 R3 的错误构造时点 | 中 | 调用方与观察者两种排队方式均有测试，结束事件无法改写聚合错误摘要 |
| P1 | 精简启动结果与取消状态 | 低 | 业务错误、外部取消和停机抢占的归因与错误引用保持一致 |
| P1 | 按需计算启动事件的单元数 | 低 | 未配置观察者时跳过计数遍历，配置后事件内容不变 |
| P2 | 统一停机结果的准备与结算 | 中 | 清理仅执行一次，保留并发 Promise 引用和各路径事件顺序 |
| P2 | 减少数组复制、重复类型与守卫逻辑 | 低至中 | 保留输入快照、错误优先级、重入保护和类型收窄 |
| P3 | 按行为拆分启动测试文件 | 低 | 每组可单独运行，原有调用顺序和断言完整保留 |

### 3.2 P1　收敛启动结果与取消状态

- [x] **让 Host 只处理一种启动结果。** [StaticStartOutcome](https://github.com/escyezi/uniz/blob/0ca17edc2fea49fd32ebb0d4f52801fa596b2f9b9e8b2dda778e35488dcfdcb4/packages/zero/src/layer1/static_runtime.ts#L53-L55) 只保留成功分支 `{ ok: true }` 和失败分支 `{ ok: false, error: unknown }`。[Host.start](../../../packages/zero/src/layer1/host.ts#L340-L405) 在 `catch` 中写入失败结果，移除 `execThrew` 和 `execThrowError`。保留 [resolveUnitError](../../../packages/zero/src/layer1/start_cancellation.ts#L218-L230) 的 `hookThrew` 与 `hookError`，以便在停机抢占时区分未抛错和 `throw undefined`。同步更新静态运行时测试中的返回值断言。
- [x] **只记录一次停机抢占。** 用 [shutdownAbortError](../../../packages/zero/src/layer1/start_cancellation.ts#L120-L128) 是否存在判断抢占，移除 `shutdownInterrupted`。在 `interruptByShutdown()` 内先记录错误再触发中止，确保同步监听器能观察到抢占。保留携带独立 `cause` 的最终错误缓存，避免重复包装和自引用。
- [x] **简化错误构造和解绑。** [取消模块](../../../packages/zero/src/layer1/start_cancellation.ts#L104-L210) 统一构造停机中断错误。外部取消的 `cause` 优先取钩子抛出值，否则取可读的信号原因。保留 `hasCause` 以区分缺少该属性和显式 `cause: undefined`。抢占时先保存 controller，再复用 `dispose()` 解绑，最后调用已保存的 controller 中止启动。
- [x] **按需统计事件数据。** 将 [startUnitCount 的遍历](https://github.com/escyezi/uniz/blob/0ca17edc2fea49fd32ebb0d4f52801fa596b2f9b9e8b2dda778e35488dcfdcb4/packages/zero/src/layer1/static_runtime.ts#L492-L503) 放入 `if (emit)`。仅有 `onStop` 的单元不计入 `start:start.unitCount`，仍须记录其进入顺序并参与逆序清理。

重点复跑 [启动取消](../../../packages/zero/test/layer1/start_cancellation_test.ts)、[静态运行时](https://github.com/escyezi/uniz/blob/0ca17edc2fea49fd32ebb0d4f52801fa596b2f9b9e8b2dda778e35488dcfdcb4/packages/zero/test/layer1/static_runtime_test.ts) 和 [Host 启动](../../../packages/zero/test/layer1/host_start_test.ts) 用例。最终信号复检、解绑和提交 `running` 之间不增加异步等待。

### 3.3 P2　统一停机结果，保留各路径的事件顺序

- [x] 对照 [抢占启动](../../../packages/zero/src/layer1/host.ts#L370-L392)、[加入回滚](../../../packages/zero/src/layer1/host.ts#L405-L445) 和[普通停机](../../../packages/zero/src/layer1/host.ts#L525-L550)，复用清理结果到 Promise 结算结果的转换逻辑。结合 R3，在 `shutting_down` 且共享 Promise 仍可取得时确定拒绝值，结束事件后才调用 `resolve` 或 `reject`。保留意外抛出 `undefined` 的失败语义。
- [x] 各路径直接编排事件。抢占时先发 `start:end` 再发 `shutdown:end`，普通停机只发 `shutdown:end`，加入回滚不追加停机事件。无人加入回滚时不创建停机 Promise。避免重新引入通用 Handler 协议。
- [x] 为 [停机测试](../../../packages/zero/test/layer1/host_shutdown_test.ts) 补充 R3 的观察者改写及 getter 重入场景，同时验证首个停机信号、共享拒绝原因和清理执行次数。

### 3.4 P2　局部去重

- [x] **静态插件数组只做一次防御性复制。** 收口到 [static_runtime.ts](https://github.com/escyezi/uniz/blob/0ca17edc2fea49fd32ebb0d4f52801fa596b2f9b9e8b2dda778e35488dcfdcb4/packages/zero/src/layer1/static_runtime.ts#L311-L333) 的 `boot()` 内单次调用 [assertArray](../../../packages/zero/src/layer1/validate.ts#L44-L53) 并发射 `boot:start`，同步消除 R2-b 的迭代器抛错同步收敛不一致，保留独立调用静态运行时与 `mountAll` 时的输入保护。
- [ ] **简化错误冻结分支（按 [PLAN2-REVIEW-FIX.md](./PLAN2-REVIEW-FIX.md) 明确跳过）。** [freezeDisposeFailure](../../../packages/zero/src/layer1/errors.ts#L166-L179) 中双静态分支用于满足严格 TS 判别联合收窄，保留现状避免引入类型断言或变更公开联合类型。
- [x] **复用观察者配置类型。** 移除 `ValidatedHostOptions`，[observer.ts](../../../packages/zero/src/layer1/observer.ts#L246-L328) 直接复用 `HostOptions`，保留运行时校验、属性单次读取和回调快照。
- [x] **提取共同守卫。** [phase.ts](../../../packages/zero/src/layer1/phase.ts#L120-L195) 提取 `assertCanEnter` 与 `isSyncMutationPhase` 供 `runPreflight` 与 `runSyncMutation` 复用，保持 `observer > phase > syncBusy` 优先级与 `runSyncRead` 嵌套读语义。

### 3.5 P3　拆分测试与完成条件

- [x] 将启动测试按行为拆分为 [host_start_test.ts](../../../packages/zero/test/layer1/host_start_test.ts)、[host_start_rollback_test.ts](../../../packages/zero/test/layer1/host_start_rollback_test.ts)、[host_start_abort_test.ts](../../../packages/zero/test/layer1/host_start_abort_test.ts) 与 [host_start_shutdown_test.ts](../../../packages/zero/test/layer1/host_start_shutdown_test.ts)。R1 的观察者用例与纯调用方用例同组保留，仅在 [test_helpers.ts](../../../packages/zero/test/layer1/test_helpers.ts) 共享通用断言与异步工具。
- [x] 各组独立运行通过，并按第 4 节完成全量复测与独立代码审查，结果另记于第 5 节。

本轮建议保留 [Plan 2 已明确的三项取舍](./PLAN2.md#L26-L30)、静态运行时独立阶段、三段逆序清理和上下文撤销时的引用释放。精简以减少重复状态和重复执行为目标。

## 4. 独立验证记录

环境为 Bun 1.5.0。对照版本从 Git 暂存区逐文件读取到临时目录。旧套件复跑时保持测试文件和辅助函数原样，仅切换 `src` 指向。未改动产品代码、测试或计划状态。

| 检查 | 结果 |
| --- | --- |
| `bun run lint` | 通过，包含格式、类型、Sheriff、oxlint 与 Knip |
| `bun run test` | 27 个文件，231 通过，0 失败，266,912 条断言 |
| `bun test ./packages/zero/test/layer1` | 129 通过 |
| `bun test ./packages/zero/test/verification` | 35 通过，含状态机、异步交错、图、GC 和规模验证 |
| 严格 TypeScript 检查 | 通过，使用下方命令 |
| `git diff HEAD --check` | 已跟踪改动通过 |
| 暂存版 `host_start_test.ts` + 暂存版源码 | 12 通过，0 失败 |
| 同一份暂存版 `host_start_test.ts` + 当前源码 | 11 通过，1 失败，首次失败在原第 704 行，预期 `START_ABORTED` 却成功 |
| 公开 API 差分验证 | R1 四组、R2 两组、R3 两组均观察到表述的差异 |

```sh
cd packages/zero
bun x --no-install tsc --ignoreConfig --noEmit --declaration --strict \
  --exactOptionalPropertyTypes --noUncheckedIndexedAccess \
  --noPropertyAccessFromIndexSignature --isolatedDeclarations \
  --target ESNext --module Preserve --moduleResolution Bundler \
  --allowImportingTsExtensions --verbatimModuleSyntax --lib ESNext,WebWorker src/index.ts
```

**复审条件**　明确 R1、R2 的兼容性决策并将调用方顺序写入测试，验证 R3 的拒绝值构造与 Promise 结算顺序，重跑专项与完整检查后再更新计划验收结论。

## 5. 整改复审与最终验收记录

**结论　复审通过。** 已按 [PLAN2-REVIEW-FIX.md](./PLAN2-REVIEW-FIX.md) 完成全部整改、优化与独立复核：

- **R1 / R2-a（方案 A 确认与基线固化）**：确认接受拆平回调层后少 1 拍微任务的更紧时序，已在 [PLAN2.md](./PLAN2.md) 明示；保留两条观察者排队用例，并补齐纯公开 API 异步 `onStart` 调用方微任务取消用例（实测在 `static:start:end { ok: true }` 之后、提交 `running` 之前命中 `finalizeBeforeCommit(true)`）及方案 A 现行时序回归测试。
- **R2-b（已修复）**：单次 `assertArray` 拷贝与 `boot:start` 发射收口至 `staticRuntime.boot()`；抛错 `Symbol.iterator`、非数组与已撤销 `Proxy` 均在 `boot()` 返回当下保持 `booting`，异步收敛至 `stopped` 并配对发射 `boot:end`，同时消除二次数组复制。
- **R3（已修复）**：通过 `prepareShutdownSettlement` + `settleShutdown` 统一普通停机、启动抢占与回滚并发加入三条路径；均在 `shutting_down` 且 `inFlightShutdown` 尚未清空时预构造 `DISPOSE_FAILED`，`stopped` 与结束事件之后结算 Promise。回归测试覆盖全部三条路径的观察者改写与 `error.message` getter 重入。
- **§3.2–§3.5 优化与拆分**：除明确跳过的 `freezeDisposeFailure` 外全部实施；原 `host_start_test.ts`（39 用例、473 断言）零损耗拆分为 4 个独立测试文件。`host.ts`（551 行）、`phase.ts`（220 行）、`start_cancellation.ts`（254 行）合计 1,025 行。

| 复审检查项 | 结果 |
| --- | --- |
| `bun run lint` | 通过（73 文件已格式化，`bun check` src 37 / test 73，`sheriff verify` 0 issues，`oxlint` 99 rules 0 warnings/errors，`knip-bun --production` 无问题） |
| `bun run test` | 30 个文件，238 通过，0 失败，267,037 条断言 |
| `bun test ./packages/zero/test/layer1` | 19 个文件，136 通过，0 失败 |
| `bun test ./packages/zero/test/verification` | 5 个文件，35 通过，0 失败 |
| 4 个拆分启动测试文件各自独立运行 | 10 + 2 + 17 + 10 = 39 通过，0 失败 |
| 严格 TypeScript 检查（`--isolatedDeclarations` 等） | `src/index.ts` 0 报错 |
| `git diff --check` | 通过 |
