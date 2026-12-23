# @escyezi/zero Layer 1 可维护性与生命周期简化计划

**进度**　已按高性价比精简指南 [PLAN2.md](./PLAN2.md)、独立审查 [PLAN2-REVIEW.md](./PLAN2-REVIEW.md) 与整改决策 [PLAN2-REVIEW-FIX.md](./PLAN2-REVIEW-FIX.md) 完成全部核心简化、审查整改与全量验证（Bun 1.5.0 下 `bun run lint` 通过，`bun run test` 通过 30 个文件、238 个测试，严格 `tsc` 0 报错）。低收益项（删 `planner.ts` 重复校验、合并两段外层逆序循环、删 `DynamicRuntime.busy`、改写 `freezeDisposeFailure` 判别分支）经评估明确保留。

[上一轮精简](../zero-layer1-simplification/PLAN.md) 已移除仅为观测而常驻的状态。[原生生命周期](../zero-host-lifecycle/PLAN.md) 引入了启动取消、停机抢占和三段清理。本轮重点是让维护者能沿一条调用路径读懂启动和停机，并减少需要同步更新的状态。

范围限于 [Layer 1](../../../packages/zero/src/layer1/)、[相关测试](../../../packages/zero/test/layer1/) 和契约文档。保持 [公开导出](../../../packages/zero/src/layer1/index.ts)、七个宿主阶段、错误码和事件结构稳定。沿用零运行时依赖与 Sheriff 分层约束。

## 1. 前置修复与回归基线

- [x] **隔离插件回调的 `this`。** 从插件记录、装配单元或数组取出函数后再调用，避免普通函数获得内部对象。保留自定义 thenable 的 `then` 接收者。[回归测试](../../../packages/zero/test/layer1/host_callbacks_test.ts) 覆盖静态注册、工厂、任务、启动与清理、动态挂载与卸载，验证启动队列不会被截断，挂载 ID 不会被改写。
- [x] **按 Host 阶段发布快照。** 即使同步装配已冻结绑定表，`booting` 仍返回冻结的空列表。进入 `booted` 的 `phase:change` 回调内即可看到完整结果。[快照测试](../../../packages/zero/test/layer1/inspect_test.ts) 同时检查提交前、阶段切换时及 `await boot()` 后的结果。
- [x] **对齐最新 Bun 运行时基线并移除 `AbortSignal.any` 降级路径。** 目标运行环境为最新 Bun（已无条件使用 `Promise.withResolvers`），不再维护缺少 `AbortSignal.any` 的事件监听降级分支。[validate.ts](../../../packages/zero/src/layer1/validate.ts) 仅保留基于 `AbortSignal.any([signal])` 的隔离派生信号桥接，[既有审查 R2-02](../zero-host-lifecycle/REVIEW2.md) 随之收口。

修复前，3 个新增用例全部失败。修复后，Bun 1.5.0 下 `bun run lint` 通过，`bun run test` 通过 26 个文件、202 个测试。后续拆分测试时以行为覆盖为准。

## 2. 目标职责

| 模块 | 负责的决定 | 简化方向 |
| --- | --- | --- |
| [host.ts](../../../packages/zero/src/layer1/host.ts) | 选择启动结果、协调并发停机、安排清理及最终事件 | 让成功、失败回滚、停机抢占三条路径直接可读 |
| [phase.ts](../../../packages/zero/src/layer1/phase.ts) | 阶段转换、操作合法性、观察者与同步重入守卫 | 保留阶段的唯一写入口，逐步移除启动和停机间的回调转交 |
| `start_cancellation.ts`（拟新增） | 一次启动的信号桥接、解绑与取消错误归因 | 收拢当前分散在 Host 和校验模块中的取消逻辑 |
| [static_runtime.ts](https://github.com/escyezi/uniz/blob/0ca17edc2fea49fd32ebb0d4f52801fa596b2f9b9e8b2dda778e35488dcfdcb4/packages/zero/src/layer1/static_runtime.ts) | 执行静态单元、记录已进入单元、逆序停机与释放 | 只维护执行和资源管理所需的状态 |
| [dynamic_runtime.ts](https://github.com/escyezi/uniz/blob/0ca17edc2fea49fd32ebb0d4f52801fa596b2f9b9e8b2dda778e35488dcfdcb4/packages/zero/src/layer1/dynamic_runtime.ts) | 同步挂卸、批次回滚、动态资源释放 | 保持同步语义，单独评估内部防重入守卫 |

## 3. 实施顺序

每一步可独立验证和回退。先拆开高风险场景的测试，再修改对应实现。避免在同一批改动中同时调整信号传播、阶段转换和清理顺序。

### 第一步　收拢在途停机 Promise

- [x] 合并入 [PLAN2.md](./PLAN2.md) 批次 2，在 `host.ts` 中用一个 `PromiseWithResolvers<void> | null` 替代分离字段，统一普通停机、抢占启动与加入回滚的创建和结算逻辑。
- [x] 启动失败自行回滚时，只有首个加入的 `shutdown()` 才创建 Promise。正常停机和抢占启动时，在任何观察者、钩子或取消监听器执行前建立共享 Promise。
- [x] 保持 `shutdown()` 为直接返回 Promise 的普通函数。每次调用先校验参数，合法的并发调用返回同一引用，后来的信号不能替换首个信号。

**验收**　正常停机、启动中断、回滚中加入均只清理一次。错误清理后所有加入者收到同一拒绝原因。无人加入时不产生未处理的拒绝。进入 `stopped` 后再次停机可成功。

### 第二步　减少重复校验和清理代码

- [x] 对照 [scope.ts](../../../packages/zero/src/layer1/scope.ts)、[planner.ts](../../../packages/zero/src/layer1/planner.ts) 和 [registry.ts](../../../packages/zero/src/layer1/registry.ts)，已在 [errors.ts](../../../packages/zero/src/layer1/errors.ts) 统一 `createDuplicateServiceError` 工厂与引用优先规则；保留 `boot.provide` 和 `boot.run` 的即时拒绝，以及注册失败后仍可继续的语义。
- [x] 检查 planner 的直接调用者并收紧注册期索引：因 `planner_test.ts` 与验证套件直接调用 `planStaticBoot` 且规划本身需要两张索引，按 [PLAN2.md](./PLAN2.md) 保留 `planner.ts` 独立校验与 `registry.ts` 写入保护；已将 `BootCollector` 索引改为仅存 `pluginId: string`，并将 `createBootRegisterScope` 提升为模块顶层函数配合撤销置空槽位，消除失败注册与动态卸载后的闭包滞留。
- [x] 评估 `runStaticDisposeEntries` 和 `stop` 的逆序遍历：内层已复用 `runAsyncUnitHooks`，外层因 `HostEvent` 判别联合类型不同，按原约束保留两个显式循环。

**验收**　同引用、同 ID 不同引用、同插件重复任务名的错误时机与 `details` 不变。清理遇错继续，失败列表按实际发生顺序排列。

### 第三步　隔离单次启动的取消逻辑

- [x] 将 [validate.ts](../../../packages/zero/src/layer1/validate.ts) 的监听器桥接和 `host.start` 的控制器、解绑函数及错误归因移到 [start_cancellation.ts](../../../packages/zero/src/layer1/start_cancellation.ts)。保留入口的单次属性读取、品牌校验和同步重入保护。
- [x] 成功提交前同步完成最后一次取消检查、解绑和切换到 `running`，中间不增加 `await`。失败时先锁定主错误并解除外部监听，避免回滚期间的超时改写错误。
- [x] 区分从未抛错、`throw undefined`、抛出信号自身原因、抛出独立错误。单元事件和最终结果应在归因一致时复用错误对象，避免 `cause` 自引用。
- [x] 沿用已确认的现代运行时基线（最新 Bun，要求原生 `AbortSignal.any`，已移除降级分支并收口 [R2-02](../zero-host-lifecycle/REVIEW2.md)），迁移后继续覆盖合成事件与传播中断测试。

**验收**　覆盖启动前取消、观察者同步取消、钩子执行中取消、最后一个微任务窗口取消及回滚期间迟到的取消。已完成的启动不再响应旧的外部信号，GC 验证通过。

### 第四步　简化 Host 与阶段控制器之间的协议

- [x] 先把 [host_start_test.ts](../../../packages/zero/test/layer1/host_start_test.ts) 中独立的场景拆成可单独执行的用例（5 组 36 个用例），按正常启动、外部取消、失败回滚、并发停机与参数校验分组。保留从公开 Host API 断言时序的测试。
- [x] 让 Host 持有当前启动会话（纯数据载体，零回调转交）及统一的共享停机对象。阶段控制器收口为 6 个原语，内置 7 态合法转换表，继续统一转换阶段并触发 `phase:change`。
- [x] 由 `host.ts` 线性编排 `boot` / `start` / `shutdown`（连 `runBoot` 一并收回），彻底移除 `BootHandlers`、`StartHandlers<TValidatedOptions>`、`ShutdownHandlers` 与旧 `ActiveStartSession` 回调转交。保留同步前置校验与异步拒绝契约。
- [x] 将仅为旧回调协议编写的 [phase_test.ts](../../../packages/zero/test/layer1/phase_test.ts) 测试替换为等价的对外行为测试与精简守卫单测。保留阶段守卫、嵌套只读、观察者隔离和错误后守卫恢复的独立验证。

| 场景 | 清理与事件顺序 | Promise 结果 |
| --- | --- | --- |
| 启动成功 | 进入 `running` 后发 `start:end` | `start()` 成功 |
| 启动失败或外部取消 | `start:rollback:start` → 三段清理 → `start:rollback:end` → `stopped` → `start:end` | 清理成功保留主错误，清理失败返回 `ROLLBACK_FAILED` |
| `shutdown()` 在回滚中加入 | 不重复清理，不补发停机事件 | 只按清理结果成功或拒绝为 `DISPOSE_FAILED` |
| `shutdown()` 抢占 `starting` | 同步进入 `shutting_down`，退出观察者守卫后中止启动，等待当前钩子结束，再发 `shutdown:start` 并清理。`stopped` 后依次发 `start:end`、`shutdown:end` | 启动拒绝为 `START_ABORTED`，停机单独按清理结果结算 |
| 从 `booted` 或 `running` 停机 | 前者跳过 `onStop`，后者完整清理 | 并发调用共享停机结果 |

**验收**　启动失败和停机抢占交错时，已发出的单元事件保留当时的错误。最终结果遵循 [生命周期契约](../../../packages/zero/src/layer1/README.md)。所有结束事件发出后才结算相关 Promise。

### 第五步　按证据评估内部阶段和双重守卫

- [x] 已评估全部静态内部阶段：`"running"` 与 `"halting"` 行为完全等价，已合并移除 `"halting"`（9 态，由 `enteredStopEntries` 精确表达停机范围），并在 `start()` 使用 `try/finally` 统一切回 `"running"`；保留 `"booted"`、`"running"` 与 `"stopped"` 对 `onStop` 范围的区分。
- [x] 已评估 Host 的 `syncBusy` 与动态运行时的 `busy`：经由 `Host` 调用时外层已完全覆盖，但 `dynamic_runtime_test.ts` 显式校验独立调用时的自防御防重入，按 [PLAN2.md](./PLAN2.md) 保留内层 `busy` 保护。

**验收**　记录每个候选状态或守卫的保留理由或删除依据。清理次序、重入错误优先级、已撤销上下文及资源释放时机均不变。

## 4. 验证与完成条件

从 `uniz` 根目录运行。每步先跑相关用例，提交前跑完整检查。

```sh
bun test ./packages/zero/test/layer1
bun test ./packages/zero/test/verification
bun run lint
bun run test
git diff --check
```

- [x] 原有七阶段方法矩阵、快照可见性、事件顺序、错误对象与 Promise 引用语义保持一致。
- [x] 三段清理按已进入单元逆序执行 `onStop`、逆序卸载动态插件、逆序执行静态 `onDispose`。被动停机单元和失败单元仍参与对应清理。
- [x] 状态机、异步交错、依赖图、GC 与规模测试通过。未引入新的常驻装配图、观察历史或运行时依赖。
- [x] 更新受影响的内部设计说明，记录各步验证结果及运行时基线要求。
