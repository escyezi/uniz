# Layer 0 & Layer 1 其余可靠性验证计划（变异测试、契约矩阵、类型系统与边界）

本文档汇总未单独拆分验证子目录的三项可靠性验证工作：**变异测试（Mutation Testing）**、**契约矩阵与已知覆盖盲点补齐**、以及 **Layer 0 精确类型契约与导出边界验证**，并与 5 个子目录专项计划共同构成 `@escyezi/zero` 的完整验证体系。

---

## 0. 验证体系总览与子目录索引

| 验证方向 | 计划文档 | 目标测试目录 |
| --- | --- | --- |
| 1. 黑盒状态机模型测试 | [state_machine/PLAN.md](./state_machine/PLAN.md) | `test/verification/state_machine/` |
| 2. 对抗性与恶意输入模糊测试 | [adversarial/PLAN.md](./adversarial/PLAN.md) | `test/verification/adversarial/` |
| 3. 静态依赖图随机属性测试 | [graph/PLAN.md](./graph/PLAN.md) | `test/verification/graph/` |
| 4. 可控异步交错与微任务时序测试 | [async_interleaving/PLAN.md](./async_interleaving/PLAN.md) | `test/verification/async_interleaving/` |
| 5. 变异测试（Stryker） | 本文档第 1 节 | 针对 `src/layer0` & `src/layer1` 全量运行 |
| 6. 契约矩阵与覆盖盲点补齐 | 本文档第 2 节 | `test/layer1/` |
| 7. Layer 0 类型契约与导出边界 | 本文档第 3 节 | `test/layer0/` & `test/boundary/` |
| 8. GC 内存回收、规模与跨运行时 | [gc/PLAN.md](./gc/PLAN.md) | `test/verification/gc/` |

---

## 1. 变异测试计划（对应原第 5 项）

### 1.1 目标
行覆盖率（当前 99.48%）只说明代码被执行过，不能证明断言足够强。`@escyezi/zero` 纯内存无 IO、全套测试仅需 ~200ms，极适合用变异测试直接量化断言杀伤力。

### 1.2 目标范围与复用配置
- **变异靶标**：
  - `packages/zero/src/layer1/host.ts`
  - `packages/zero/src/layer1/planner.ts`
  - `packages/zero/src/layer1/scope.ts`
  - `packages/zero/src/layer1/validate.ts`
  - `packages/zero/src/layer1/errors.ts`
  - `packages/zero/src/layer0/service.ts`、`packages/zero/src/layer0/plugin.ts`
- **复用基础设施**：复用仓库现有的 [stryker.config.mjs](../../../../doc/test-pruning/scripts/stryker.config.mjs) 与 `bun-junit-runner.mjs`，将 `STRYKER_MUTATE` 定向到 `packages/zero/src/**/*.ts`，在 `packages/zero` 范围内仅跑 `packages/zero/test/` 以保持秒级迭代。

### 1.3 重点关注的高危变异类别
重点审查以下关键安全防线是否被 100% 杀死（Killed）：
1. **撤销门控**：删掉 `scope.revoke()` 或反转 `if (!active)`；
2. **重入与阶段守卫**：删除 `syncBusy = true/false`、改写 `currentPhase !== ...` 条件、`inFlightShutdown` 建立时机前移/后移；
3. **清理与回滚顺序**：颠倒 LIFO 循环方向（`i--` / `i++`）、移除 `mounted.delete(entry.plugin)` 先于 `runSyncDisposeHooks` 的顺序约束；
4. **不可变与防御快照**：删掉 `Object.freeze(...)`、删掉数组浅拷贝 `[...value]`、破坏单次 getter 读取；
5. **引用与 ID 隔离**：将 `providerByRef` / `bindings.get(ref)` 误改为按 `id` 匹配，或删除 `DUPLICATE_SERVICE` 的引用/id 双重校验；
6. **异步边界**：破坏 `isThenable` 的 `typeof === "function"` 或 `value !== null` 判断、删除 `value instanceof Promise` 的 `.catch(() => {})` 静默处理。

### 1.4 退出标准
- Layer 1 核心模块**逻辑变异得分 ≥ 95%**（剔除纯诊断错误文案字符串字面量等等价变异）；
- 每一个 `Survived` 变异都必须有明确处置：补充对应断言测试将其杀死，或在复盘记录中说明其为等价/纯文案变异。

---

## 2. 契约矩阵与已知覆盖盲点补齐计划（对应原第 6 项）

本节补齐回归测试落实到现有 `packages/zero/test/layer1/` 目录（避免与 `verification/` 的性质测试重复，聚焦规范逐条锁死）。

### 2.1 完整「6 阶段 × 9 方法」可用性矩阵测试
严格对照 [layer1/README.md](../../src/layer1/README.md#L74-L84) 的状态可用性表，编写数据驱动表测试，显式验证全部 **54 个格子**：

- **6 种状态**：
  1. `created`
  2. `booting`（含 `register` 中、异步 `create` 中、失败回滚异步 `onDispose` 中）
  3. `running`（空闲）
  4. `running`（同步回调中：覆盖 `mount`、`mountAll`、失败回滚 `onDispose`、`unmount` `onDispose`）
  5. `shutting_down`（覆盖 Phase 1 动态同步清理中、Phase 2 静态异步清理中）
  6. `stopped`（覆盖正常停机后、`created -> shutdown` 后、`boot` 失败回滚后）
- **9 个公开方法**：
  `phase()`、`mountedPlugins()`、`boot()`、`mount()`、`mountAll()`、`unmount()`、`use()`、`tryUse()`、`shutdown()`。
- **额外硬约束断言**：在所有非允许状态下，`boot()` 与 `shutdown()` 必须以 **rejected Promise** 返回（绝不同步 throw），同步方法必须同步 throw 精确的 `ZeroErrorCode`。

### 2.2 全部 13 个 `ZeroErrorCode` 契约核对
逐一核对以下全部错误码均有「精确触发路径 + `instanceof ZeroError` + `code` + `cause`/`errors` 结构 + 宿主状态一致性」断言：
`INVALID_ARGUMENT`、`INVALID_SERVICE_VALUE`、`ASYNC_NOT_SUPPORTED`、`INVALID_PHASE`、`REENTRANT_OPERATION`、`CONTEXT_REVOKED`、`DUPLICATE_PLUGIN`、`DUPLICATE_SERVICE`、`MISSING_DEPENDENCY`、`DEPENDENCY_CYCLE`、`SERVICE_NOT_FOUND`、`DISPOSE_FAILED`、`ROLLBACK_FAILED`。

### 2.3 当前覆盖率报告直接暴露的 4 处缺口补齐
1. [host.ts#L192](../../src/layer1/host.ts#L192)：`mountAll([p1, p1])`（批次内同对象引用重复）与 `mountAll([alreadyMounted])`（与已挂载同对象引用重复）→ 均零副作用抛 `DUPLICATE_PLUGIN`。
2. [scope.ts#L81-L84](../../src/layer1/scope.ts#L81-L84)：`host.use(unprovidedSvc)` 与 `ctx.use(unprovidedSvc)` 在全局完全不存在同名服务时的纯缺失路径 → 抛 `SERVICE_NOT_FOUND` 且消息包含 `has no static provider`。
3. [validate.ts#L38](../../src/layer1/validate.ts#L38)：`deps: null`、`deps: 123`、`optDeps: "bad"` 等非对象/null 输入 → 抛 `INVALID_ARGUMENT`。
4. [validate.ts#L139](../../src/layer1/validate.ts#L139)：显式传入空对象 `deps: {}` / `optDeps: {}` → 正常通过且 `ctx.deps` / `ctx.optDeps` 为冻结空对象。

### 2.4 其他行为盲点补齐
- `mount()` 与 `mountAll()` **失败回滚 `onDispose` 期间**的重入拦截（断言 `syncBusy` 仍生效，调用 `mount` / `mountAll` / `unmount` / `shutdown` 均报 `REENTRANT_OPERATION`）；
- `mountAll([a, b, c])` 在 `c` 失败回滚时，`c` / `b` / `a` 各自 `onDispose` 内观测到的 `host.mountedPlugins()` 依次为 `[a, b]` → `[a]` → `[]`；
- `boot.provide` 抛出未捕获 `DUPLICATE_SERVICE` 时整个 `boot()` 零副作用失败并转入 `stopped`。

- **建议落位文件**：
  - `packages/zero/test/layer1/host_phase_matrix_test.ts`（或并入对应 `host_*_test.ts`）。

---

## 3. Layer 0 类型契约矩阵与导出边界验证计划（对应原第 7 项）

Layer 0 几乎没有运行期分支，其可靠性核心在于 **TypeScript 编译期类型推导精确性、不变性防误用、严格配置兼容性以及零依赖导出面锁死**。

### 3.1 精确类型断言矩阵（落位 `packages/zero/test/layer0/`）
在现有 [layer0_test.ts](../layer0/layer0_test.ts) 基础上（或拆出 `type_contracts_test.ts`），引入零依赖精确类型等式工具：

```ts
type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;
type Expect<T extends true> = T;
```

逐项锁死以下类型契约：
1. **精确依赖推断（防退化为 `any` / `unknown`）**：
   - `ctx.deps.config` 精确等于 `AppConfig`；
   - `ctx.optDeps.metrics` 精确等于 `MetricsService | undefined`；
   - 省略 `deps` / `optDeps` 时，`ctx.deps` 与 `ctx.optDeps` 精确等于 `Record<never, never>`；
   - `ServiceImplementation<typeof svc>` 精确等于 `T`；`ServiceImplementation<AnyServiceDefinition>` 精确等于 `never`。
2. **边界泛型与特殊类型不变性**：
   - `ServiceDefinition<unknown>`、`ServiceDefinition<never>`、`ServiceDefinition<A | B>`、`ServiceDefinition<readonly string[]>` 彼此间及与 `ServiceDefinition<Dog>` 均保持严格不变（不可协变或逆变赋值）；
   - 带泛型方法或重载方法的服务接口可完整保留方法签名。
3. **`NoInfer<T>` 防拓宽**：
   - `boot.provide(dogService, { create: () => animal })`（同步与异步）均报错；
   - `boot.provide(unionService, ...)` 中返回越界联合成员报错，返回子类型成员合法。
4. **结构只读保护**：
   - 写入 `service.id = ...`、`staticPlugin.id = ...`、`staticPlugin.kind = ...`、`dynamicPlugin.mount = ...`、`ctx.id = ...` 均触发 `@ts-expect-error`。
5. **`DisposeScope` 最小交集契约**：
   - `BootContext` 与 `MountContext` 均可无损赋值给 `DisposeScope`；
   - `DisposeScope` 上传异步 `onDispose(async () => {})` 受同步 `() => void` 契约约束（或明确验证 `BootContext.onDispose` 允许 `Promise<void>` 而 `MountContext.onDispose` 拒绝异步返回）。

### 3.2 严格 `tsconfig` 兼容检查
除了默认 `bun check -p . && bun check -p test`，额外验证一份更严苛的临时/专用编译选项组合（不放宽源码要求）：
- `exactOptionalPropertyTypes: true`
- `noUncheckedIndexedAccess: true`
- `noPropertyAccessFromIndexSignature: true`
- `isolatedDeclarations`（评估公共 API 是否均带显式返回类型注释）

验证外部消费项目在最严格 TS 编译选项下引入 `@escyezi/zero` 不会触发任何类型错误。

### 3.3 公开导出面快照与包边界测试（落位 `packages/zero/test/boundary/`）
在 [zero_dependencies_test.ts](../boundary/zero_dependencies_test.ts) 中新增：
1. **运行时导出精确快照**：断言 `Object.keys(await import("../../src/index.ts")).sort()` 严格等于 `["ZeroError", "createHost", "defineDynamicPlugin", "defineService", "defineStaticPlugin"]`，防止私有模块（`planner`、`scope`、`validate` 等）意外泄露。
2. **Layer 0 零副作用/零状态检查**：确认 `defineService` / `defineStaticPlugin` / `defineDynamicPlugin` 返回值均为 `Object.isFrozen === true`，且重复调用互不共享内部状态。

---

## 4. 推荐落地顺序

1. **前置修复**：先修复 [adversarial/PLAN.md](./adversarial/PLAN.md) 第 2 节发现的 `formatErrorSummary` / `shutdown()` 极端抛错挂起隐患；
2. **夯实基线**：落地本文档第 2 节（6×9 矩阵 + 4 处覆盖缺口）与第 3 节（Layer 0 精确类型断言 + 导出快照）；
3. **系统验证**：按 `state_machine` → `adversarial` → `graph` → `async_interleaving` → `gc` 顺序落地 5 个子目录的自动化验证套件；
4. **变异终审**：最后运行本文档第 1 节的 Stryker 变异测试，逐条清零高危存活变异，形成最终可靠性闭环。
