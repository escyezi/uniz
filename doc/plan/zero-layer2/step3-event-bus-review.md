# Step 3 Review 记录：`src/layer2/event_bus/` 与 `src/layer2/_internal/` 深度审查

所属总体计划：[README.md](./README.md)  
对应设计计划：[step3-event-bus.md](./step3-event-bus.md)  
审查基线：`feature-zero-layer2` 分支工作区（Step 3 实施完成态）  
日期：2026-12-18  
状态：已完成（`M-01`、`L-01`、`T-01` ~ `T-03` 与 `D-01` ~ `D-02` 全部按 TDD 收口并验收通过）

---

## 1. 审查范围与基线结论

### 1.1 审查范围
- 生产代码：[packages/zero/src/layer2/event_bus/](../../../packages/zero/src/layer2/event_bus/)（`errors.ts`、`event_bus.ts`、`definition.ts`、`index.ts`）、[packages/zero/src/layer2/_internal/](../../../packages/zero/src/layer2/_internal/)（`blueprint.ts`、`validate.ts`、`index.ts`）、[packages/zero/src/layer2/index.ts](../../../packages/zero/src/layer2/index.ts)、[packages/zero/src/layer2/README.md](../../../packages/zero/src/layer2/README.md)
- 重构复用面：[packages/zero/src/layer2/scoped/](../../../packages/zero/src/layer2/scoped/) 与 [packages/zero/src/layer2/pipeline/definition.ts](../../../packages/zero/src/layer2/pipeline/definition.ts)
- 架构与边界门禁：[packages/zero/sheriff.config.ts](../../../packages/zero/sheriff.config.ts)、[packages/zero/test/boundary/zero_dependencies_test.ts](../../../packages/zero/test/boundary/zero_dependencies_test.ts)
- 单元测试：[packages/zero/test/layer2/event_bus_test.ts](../../../packages/zero/test/layer2/event_bus_test.ts)
- 设计文档：[doc/plan/zero-layer2/README.md](./README.md)、[doc/plan/zero-layer2/step3-event-bus.md](./step3-event-bus.md)

### 1.2 审查基线与修复后验收对比
| 检查项 | 命令 / 选项 | 审查前基线 | 修复后验收 |
| --- | --- | --- | --- |
| 格式化 / 类型 / 架构 / 环路 Lint / 死代码 | `bun run lint` | 通过（66 files；`fmt` / `bun check` src 36 & test 66 / `sheriff` / `oxlint` 99 rules / `knip-bun` 全绿） | 通过（66 files；`fmt` / `bun check` src 36 & test 66 / `sheriff` / `oxlint` 99 rules / `knip-bun` 全绿） |
| Sheriff 模块标签核验 | `(cd packages/zero && bun x sheriff list)` | `src/layer2/_internal` 准确命中 `layer:2:internal` | `src/layer2/_internal` 准确命中 `layer:2:internal` |
| 全量测试套件 | `bun run test` | 通过（178 pass / 24 files，259,926 expect） | 通过（179 pass / 24 files，259,951 expect） |
| Layer 2 覆盖率 | `bun --cwd packages/zero test --coverage test/layer2/scoped_test.ts test/layer2/derived_test.ts test/layer2/pipeline_test.ts test/layer2/event_bus_test.ts` | `src/layer2/**` 全 20 文件 **100.00% Funcs / 100.00% Lines**（60 tests / 8,144 expect） | `src/layer2/**` 全 20 文件 **100.00% Funcs / 100.00% Lines**（61 tests / 8,169 expect） |
| 严格 TS 选项探针 | `(cd packages/zero && bun x tsc --ignoreConfig --noEmit --declaration --strict --exactOptionalPropertyTypes --noUncheckedIndexedAccess --noPropertyAccessFromIndexSignature --isolatedDeclarations --target ESNext --module Preserve --moduleResolution Bundler --allowImportingTsExtensions --verbatimModuleSyntax --lib ESNext,WebWorker src/layer2/index.ts)` | `src/layer2/index.ts` **0 报错** | `src/layer2/index.ts` **0 报错** |

### 1.3 总体结论
Step 3 整体架构与分层边界清晰，无循环依赖与外部依赖违规，单令牌蓝图、多 `Host` 隔离、`ScopedList` 快照隔离与故障隔离均符合设计契约。本次对抗性审查定位出 **1 项 Medium 级内存滞留缺陷**、**1 项 Low 级公开错误构造器健壮性缺陷**、**3 组 Low 级测试盲点** 及 **2 组 Low 级文档漂移**，现已全部按 TDD 收口并完成终审验收。

---

## 2. 问题与改进清单总览

| 编号 | 级别 | 类别 | 位置 | 摘要 | 状态 |
| --- | --- | --- | --- | --- | --- |
| **M-01** | **Medium** | GC 内存滞留 / 性能 | [event_bus.ts](../../../packages/zero/src/layer2/event_bus/event_bus.ts) | `createDisposeBridge` 未清空 `onCommittedDetach` / `onInlineDispose` / `isCommitted`，存活 `DisposeScope` 在 `dispose()` 或失败后永久钉住整个 `EventBus` 及其余监听者；且每次 `on()` 额外分配 3 个内联闭包 | 已完成 |
| **L-01** | **Low** | 防御性边界 | [errors.ts](../../../packages/zero/src/layer2/event_bus/errors.ts) | `EventBusError` 构造器处理 `options.failures` 时对稀疏数组保留 `undefined` 空洞、对非对象元素直接抛未包装 `TypeError`，与其对非法 `options` / `options.failures` 的防御容错不一致 | 已完成 |
| **T-01** | **Low** | 测试盲点 | [event_bus_test.ts](../../../packages/zero/test/layer2/event_bus_test.ts) | 缺少 `emitOptions` 空对象 / `{ onError: undefined }` 回退总线级 `onError`、多失败下 `emitOptions.onError` 单次读取、以及篡改自有 `.then` 的原生 Promise 不阻塞结算的回归用例 | 已完成 |
| **T-02** | **Low** | 测试盲点 | [event_bus_test.ts](../../../packages/zero/test/layer2/event_bus_test.ts) | 缺少既有非空桶重入（在 `s2.onDispose` 中注销唯一既有监听者 `s1`，含成功与随后抛错双分支）及“内联同步 dispose 后再抛错”回归用例 | 已完成 |
| **T-03** | **Low** | 测试盲点 (类型) | [event_bus_test.ts](../../../packages/zero/test/layer2/event_bus_test.ts) | 缺少 `symbol` 键排除、`Events extends object` 拒绝原始类型、`EventBusDefinition.on` 拒绝错误载荷回调类型、及省略泛型参数安全收敛为 `EventName = never` 的类型断言 | 已完成 |
| **D-01** | **Low** | 文档准确性 | [packages/zero/src/layer2/README.md](../../../packages/zero/src/layer2/README.md) | `pipeline` 与 `scoped` 小节依赖描述漏记 Step 3 抽离后新增的 `_internal` 门面 | 已完成 |
| **D-02** | **Low** | 文档准确性 | [doc/plan/zero-layer2/README.md](./README.md) | 第 31 行依赖规则未提及 `../_internal/index.ts`；第 46 行未纳入 `defineEventBus` 且「后续声明式管道」措辞已过时 | 已完成 |

---

## 3. 问题详情与修复方案

### M-01：`createDisposeBridge` 清理不彻底导致存活 `DisposeScope` 永久滞留 `EventBus`

- **位置**：[event_bus.ts#L108-L152](../../../packages/zero/src/layer2/event_bus/event_bus.ts#L108-L152)、[event_bus.ts#L246-L258](../../../packages/zero/src/layer2/event_bus/event_bus.ts#L246-L258)
- **问题说明**：
  `createDisposeBridge` 虽清空了 `activeCleanup` 与 `activeBucket`，但注册给 `validatedScope.registerDispose` 的内层闭包仍持久捕获 `onCommittedDetach`、`onInlineDispose` 与 `isCommitted`。由于 `onCommittedDetach` 闭包持有 `validatedEvent` 及 `createEventBus` 作用域（`buckets`、`pruneBucket`、`totalSize`、`version`），只要长生命周期或自定义 `DisposeScope` 在 `dispose()` 后（或 `registerDispose` 记录 hook 后抛错）保持存活，整个不再被引用的 `EventBus` 实例及其所有其他 topic 的监听者与 cargo 均无法被 GC 回收。此外，每次 `on()` 调用均分配 3 个内联闭包。
- **修复方案**：
  1. 在 `createEventBus` 中只创建一次总线级 `onCommittedDetach(event, bucket)` 回调，消除每次 `on()` 的内联闭包分配；
  2. 引入轻量 `DisposeBridgeState` 单一状态槽，内层 dispose hook 仅捕获 `activeState`，并在触发注销或 `registerDispose` 抛错时统一置 `activeState = undefined`（同时清空 `cleanup`），确保注销或失败后 hook 闭包零引用滞留；
  3. 先在 `event_bus_test.ts` 编写失败的 GC 回归测试（验证丢弃 `bus` 后，存活 `ManualScope` 在 `dispose()` 与记录 hook 后抛错两种路径下均不滞留 `bus` 与无关 topic cargo），再落地修复转绿。

---

### L-01：`EventBusError` 构造器对异常 `options.failures` 数组元素容错不一致

- **位置**：[errors.ts#L21-L36](../../../packages/zero/src/layer2/event_bus/errors.ts#L21-L36)、[errors.ts#L72-L75](../../../packages/zero/src/layer2/event_bus/errors.ts#L72-L75)
- **问题说明**：
  公开构造器 `new EventBusError(code, message, options)` 已对非对象 `options` 及非数组 `options.failures` 做容错回退 `EMPTY_FAILURES`，但对稀疏数组（`Array.prototype.map` 保留空洞产生 `undefined` 槽位）和包含 `null`/非对象元素的数组会破坏 `readonly EventListenerFailure[]` 不变量或抛出原始 `TypeError`。
- **修复方案**：
  1. 先在 `event_bus_test.ts` 补齐稀疏数组与含非对象元素数组的构造器失败用例；
  2. 将 `freezeFailures` 改为按索引致密遍历（跳过空洞与非对象条目），有效条目为空时返回共享 `EMPTY_FAILURES`，否则返回冻结数组。

---

### T-01 ~ T-03：测试覆盖盲点补齐

- **T-01**：在 `event_bus_test.ts` 补充：
  - 总线级 `onError` 下，`emit(..., {})` 与 `emit(..., { onError: undefined })` 均回退总线级 `onError`；
  - 多监听者失败时 `emitOptions.onError` 一次性 getter 仅读取一次；
  - 监听者与 `onError` 返回自有 `.then` 被篡改的原生 `Promise`（`p.then = () => {}` 与抛错 `.then`）均正常结算、不被阻塞。
- **T-02**：在 `event_bus_test.ts` 补充：
  - 既有单监听者桶中，`s2.onDispose` 注销 `s1` 后继续成功注册（验证 `pendingAdds` 护桶），以及 `s2.onDispose` 注销 `s1` 后再抛错（验证 `finally` 正确回收空桶）；
  - `scope.onDispose(hook)` 先同步调用 `hook()` 再抛错时，`size` / `version` 不变且空桶被回收。
- **T-03**：在 `event_bus_test.ts` 编译期类型测试中补充 `symbol` 键排除、`createEventBus<string>()` / `defineEventBus<number>("x")` 拒绝、`def.on(ctx, "started", (p: number) => {})` 拒绝、以及省略泛型参数时 `EventName` 收敛为 `never` 的断言。

---

### D-01 & D-02：文档同步

- **D-01**：更新 [packages/zero/src/layer2/README.md](../../../packages/zero/src/layer2/README.md) 中 `pipeline`（第 41 行）与 `scoped`（第 53 行）的依赖说明，补充 `_internal` 门面。
- **D-02**：更新 [doc/plan/zero-layer2/README.md](./README.md) 第 31 行补充 `../_internal/index.ts`、第 46 行补充 `defineEventBus` 并去除过时的「后续」措辞，同时在 Step 3 表格中链接本 Review 文档。

---

## 4. 已知设计权衡（非缺陷，供备查）

1. **同步抛错监听者在无 `onError` 路径下的微任务节奏**：`dispatchEvent` 为标准 `async` 循环，Listener 0 同步启动；成功或进入 `onError` 时因 `await` 切入微任务后再跑后续监听者，无 `onError` 且同步抛错时 `catch` 无 `await` 会继续在当前同步栈进入下一监听者。该行为仍严格满足串行注册序、快照隔离与纯 Promise 收敛契约。
2. **`on()` 经由 `ScopedList` 的二次校验**：`EventBus.on` 单次校验 `scope` 后通过 `bridgeScope` 委托 `ScopedList.add`（内部再校验一次 `bridgeScope`），这是遵守 Sheriff 模块门面封装边界的有意取舍。

---

## 5. 收口与验收清单

- [x] **M-01**（TDD）：先补 GC 回归测试复现滞留，再重构 `createDisposeBridge` 单状态槽释放与总线级 `onCommittedDetach` 转绿；
- [x] **L-01**（TDD）：先补稀疏/含非对象 `failures` 构造器用例复现，再加固 `freezeFailures` 转绿；
- [x] **T-01 ~ T-03**：补齐 `emitOptions` / 篡改 `.then` / 既有桶重入与内联抛错 / 编译期类型契约测试；
- [x] **D-01 / D-02**：同步 `src/layer2/README.md`、`doc/plan/zero-layer2/README.md` 与本 Review 文档状态；
- [x] **终审验收**：重跑 `bun run fmt && bun run lint`、`bun run test`（179/179）、Layer 2 全 20 文件 100.00% Funcs / 100.00% Lines 覆盖率与严格 `tsc` 探针全绿。
