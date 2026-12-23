# `@escyezi/zero` Layer 1 状态收敛与可观测性精简计划

状态：已完成  
日期：2026-12-19（实施完成：2026-12-20）  
适用范围：`packages/zero/src/layer1/`、`packages/zero/test/` 及相关契约文档（并与 [zero-host-lifecycle/PLAN.md](../zero-host-lifecycle/PLAN.md) 协同）

---

## 1. 背景与重构动机

当前 Layer 1（11 个文件，约 3,260 行）在 `static_runtime.ts` 和 `dynamic_runtime.ts` 中维护了大量**仅为拉模式 `host.inspect()` 服务、核心运行逻辑完全不读**的平行状态，其中以 `BootUnit` / `TrackedBootUnit` 最重：

1. **生命周期错配与 `running` 期内存滞留**：
   - `BootUnit` 本质是 `boot()` 期间的一次性 DAG 调度 IR，但当前通过 `trackedUnits: TrackedBootUnit[]` 常驻整个 `running` 阶段直到 `shutdown()`；
   - `TrackedBootUnit.unit` 一直强引用所有静态插件的 `create` / `execute` 闭包、`ServiceDefinition` 令牌以及全部 `deps` / `optDeps` 引用（含未命中的可选依赖），导致 `running` 期间滞留大量初始化期闭包与捕获变量。
2. **拉模式把“过程”强行实体化成了平行状态机**：
   - `BootUnitStatus`（6 态）与 `ServiceSnapshot.bound` 在稳态下信息量为 0（`created`/`stopped` 为空，`running` 恒为 `"ready"` / `true`），失败后进 `stopped` 立即清空连 `"failed"` 也不可见；
   - `ActiveOperationSnapshot`（6 种变体）中同步操作（`boot_collect` / `dynamic_mount` / `dynamic_unmount`）不会让出事件循环，外部根本拉取不到，却迫使 `static_runtime` 与 `dynamic_runtime` 各自手写 `prevActive` 压栈/恢复并保持「控制流 ↔ `onEvent` ↔ `inspect()`」三方严格同步。
3. **同一概念 4 重表示 + 跨模块反向耦合**：
   - 一个静态单元同时存在 `BootUnit`、`BootUnitDescriptor`、`TrackedBootUnit`、`StaticDisposeUnitTarget` 4 套结构；
   - `planner.ts` 被迫反向依赖 `observer.ts`，即便未配置 `onEvent` 也从不调 `inspect()`，仍为每个单元深度构造并冻结 `BootUnitDescriptor` 树；
   - `static:dispose:start/end` 事件挂了完整的 `BootUnitDescriptor`（含 `deps`/`optDeps`），迫使图元数据一直活到 `shutdown()`。
4. **为即将落地的 `onStart` / `onStop`（[zero-host-lifecycle/PLAN.md](../zero-host-lifecycle/PLAN.md)）提前去债**：
   - 若在现状上直接叠加 `onStart` / `onStop`，`BootUnitStatus` 将从 6 态膨胀至 **10 态**，`ActiveOperationSnapshot` 将从 6 种膨胀至 **9 种**，`TrackedBootUnit` 将继续堆叠 `startHooks` / `stopHooks` / `enteredStart` 等字段；
   - 先完成本次 Layer 1 状态收敛，后续引入 `onStart` / `onStop` 时即可完全免除上述状态机膨胀。

---

## 2. 核心设计原则（可观测性与可维护性的平衡点）

采用**「推拉分工、内核零额外观测状态、已提交稳态原子可见」**原则：

1. **拉模式 `host.inspect()` = 已提交运行态的纯数据零额外状态投影**：
   - 只暴露内核**本来就必须持有**的已提交运行态数据（`phase`、`staticPlugins`、`services`、`dynamicPlugins`）；
   - **`boot()` 对 `inspect()` 严格原子**：`boot()` 全部成功冻结前，`staticPlugins` 与 `services` 均为 `[]`（与 `use()` / `tryUse()` 的生效边界完全一致）；
   - **不维护任何只为 `inspect()` 存在的影子状态机**：移除 `bootUnits`、`BootUnitStatus`、`BootUnitSnapshot`、`ServiceSnapshot.bound`、`activeOperation`。
2. **推模式 `onEvent` = 无状态生命周期过程流**：
   - 过程观测（启动拓扑计划、逐单元执行与失败、回滚、热插拔、逆序停机、异步卡死定位）全部由 `onEvent` 承载；
   - 内核在既有控制流节点上同步 `emit?.(...)`，**不为此常驻历史状态或过程栈**；
   - 未配置 `onEvent` 时零 `BootUnitDescriptor` 构造与冻结开销；
   - 深度诊断能力（耗时统计、逐单元进度面板、异步 hang 看门狗、`stopped` 后失败复盘）由上层通过订阅 `onEvent` 在外部组合实现，不受 Layer 1 无时钟与 `stopped` 清空约束，能力反而更强。
3. **`BootUnit` 严格限定为启动期临时 IR**：
   - `collect → plan → execute` 全部作为 `boot()` 的局部变量，执行结束立刻释放，**`running` 期间零 `BootUnit` 闭包或 `ServiceDefinition` 依赖引用滞留**；
   - 跨过 `boot()` 存活到 `shutdown()` 的，**仅限注册了 `onDispose` 的单元的轻量归属标识（`StaticUnitIdentity`）与清理钩子栈**。
4. **保持内部模块独立边界与既有运行时导出**：
   - 保持 `StaticRuntime` / `DynamicRuntime` / `ServiceRegistry` / `BootCollector` / `planStaticBoot` 各自独立可单测的自防御边界（不做激进扁平化重写）；
   - Layer 1 运行时导出维持 `["ZeroError", "createHost"]`，零新增运行时导出符号，零外部依赖，严格维持 Sheriff 分层边界。

---

## 3. 目标公开契约与类型变更

### 3.1 `HostSnapshot`（精简为已提交稳态投影）

```ts
/** Pure-data registration snapshot of a frozen static service. */
export interface ServiceSnapshot {
  readonly serviceId: string;
  readonly pluginId: string;
}

/** Pure-data snapshot of a currently mounted dynamic plugin. */
export interface DynamicPluginSnapshot {
  readonly pluginId: string;
  readonly disposeHookCount: number;
}

/** Deeply frozen, JSON-serializable snapshot of a `Host` returned by `host.inspect()`. */
export interface HostSnapshot {
  readonly phase: HostPhase;
  readonly staticPlugins: readonly string[];
  readonly services: readonly ServiceSnapshot[];
  readonly dynamicPlugins: readonly DynamicPluginSnapshot[];
}
```

各字段的唯一事实来源（Single Source of Truth）与全阶段行为：

| 字段 | 唯一事实来源 | `created` | `booting` | `running` | `shutting_down` | `stopped` |
| --- | --- | --- | --- | --- | --- | --- |
| `phase` | `HostPhaseController` | `"created"` | `"booting"` | `"running"` | `"shutting_down"` | `"stopped"` |
| `staticPlugins` | `StaticRuntime.staticPluginIds`（单个保序 `Set`） | `[]` | `[]`（未提交） | 全部静态插件 ID | 保持至静态清理结束 | `[]` |
| `services` | `ServiceRegistry.byRef`（仅 `"frozen"` 态可见） | `[]` | `[]`（未冻结） | 全部已冻结静态服务 | 保持至 `registry.clear()` | `[]` |
| `dynamicPlugins` | `DynamicRuntime.mounted`（按挂载序） | `[]` | `[]` | 当前已挂载动态插件 | Stage 1 随逆序卸载逐个缩减，Stage 2 为 `[]` | `[]` |

### 3.2 静态单元标识统一：`StaticUnitIdentity` vs `BootUnitDescriptor`

将单元的**轻量身份标识**与**启动期依赖图描述**彻底分离：

```ts
/** Lightweight pure-data identity of a static unit (`provide` or `run`), free of dependency graph metadata and live refs. */
export type StaticUnitIdentity =
  | {
      readonly kind: "provide";
      readonly pluginId: string;
      readonly serviceId: string;
      readonly label: string;
    }
  | {
      readonly kind: "run";
      readonly pluginId: string;
      readonly runName: string;
      readonly label: string;
    };

/** Ephemeral boot-plan descriptor of a static unit including dependency edge metadata (emitted only via `boot:plan`). */
export type BootUnitDescriptor = StaticUnitIdentity & {
  readonly deps: readonly BootDepSnapshot[];
  readonly optDeps: readonly BootOptDepSnapshot[];
};
```

- `scope.ts` 原 `StaticDisposeUnitTarget` 直接统一为 `StaticUnitIdentity`，消除重复定义；
- **`boot:plan`** 唯一携带 `units: readonly BootUnitDescriptor[]`（含 `deps` / `optDeps` 与 `resolved: boolean`），仅在配置了 `onEvent` 时按需构造，发完即弃；
- **`boot:unit:start`、`boot:unit:end`、`static:dispose:start`、`static:dispose:end`** 统一携带轻量的 `unit: StaticUnitIdentity`（不重复携带 `deps` / `optDeps`），与 `StaticDisposeFailure` 及未来的 `static:start:*` / `static:stop:*` 保持完全同构。

### 3.3 `packages/zero/src/layer1/index.ts` 类型导出变化

- **移除类型**：`ActiveOperationSnapshot`、`BootUnitSnapshot`、`BootUnitStatus`
- **新增类型**：`StaticUnitIdentity`
- **修改类型**：
  - `HostSnapshot`：移除 `bootUnits`、`activeOperation`
  - `ServiceSnapshot`：移除 `bound`
  - `HostEvent`：`boot:unit:start`、`boot:unit:end`、`static:dispose:start`、`static:dispose:end` 的 `unit` 统一改为 `StaticUnitIdentity`
- **保持不变**：`ZeroError`、`createHost`、`Host` 接口方法签名、`HostPhase`、`HostOptions`、`BootDepSnapshot`、`BootOptDepSnapshot`、`BootUnitDescriptor`、`DynamicPluginSnapshot`、全部错误码与 `DisposeFailure` 结构。

---

## 4. 内部架构与状态收敛设计

### 4.1 `StaticRuntime` 状态前后对比

**重构前（[static_runtime.ts](https://github.com/escyezi/uniz/blob/46a98e6ee312e446f1e57c6f82a0269952d0e9107b697d2d2c20e252492040c4/packages/zero/src/layer1/static_runtime.ts#L80-L160)）**：
- `currentPhase`（5 态）
- `staticPluginIds: ReadonlySet<string>` + `staticPluginList: readonly string[]`（双份插件 ID，赋值时机分裂）
- `trackedUnits: TrackedBootUnit[]`（包含 `unit` 闭包/token、`descriptor` 冻结树、6 态 `status`、`bound`、`hooks`，常驻至 `shutdown`）
- `disposableUnits: TrackedBootUnit[]`（指向同一厚重对象）
- `activeOperation`（手动 `prevActive` 压栈恢复）

**重构后**：
```ts
interface StaticDisposeEntry {
  readonly target: StaticUnitIdentity;
  readonly hooks: readonly AsyncDisposeHook[];
}

// StaticRuntime 全部持久化状态（仅 3 项）：
let currentPhase: StaticRuntimePhase = "idle";
let staticPluginIds: ReadonlySet<string> = EMPTY_PLUGIN_IDS;
const disposeEntries: StaticDisposeEntry[] = [];
```

关键细节：
1. **`staticPluginIds` 合二为一且严格原子提交**：
   - `validateStaticPlugins` 仅返回 `{ validatedPlugins, pluginIds }`（不再维护 `pluginIdList`，发射 `boot:plan` 时直接传入 `[...pluginIds]`）；
   - `staticPluginIds` 仅在 `boot()` 全部单元成功、即将冻结 `registry` 切入 `"active"` 时写入，`clearState()` 时重置为 `EMPTY_PLUGIN_IDS`；
   - `hasPluginId(id)` 直接返回 `staticPluginIds.has(id)`，`pluginIds()` 直接返回 `staticPluginIds.size === 0 ? EMPTY_STRING_LIST : Object.freeze([...staticPluginIds])`，零阶段特判。
2. **`BootUnit` 全程留在 `boot()` 栈帧中**：
   - `validateStaticPlugins` → `collectStaticUnits` → `planStaticBoot` 全部产物都是 `boot()` 局部变量；
   - 若 `emit` 存在，调用 `buildBootPlanDescriptors(plannedUnits)` 发射一次 `boot:plan` 并立即丢弃该数组；若 `emit === undefined`，**零 descriptor 分配**；
   - 按拓扑序执行每个 `unit` 时，仅构造冻结的 `target: StaticUnitIdentity`（同时供 `boot:unit:*` 事件与清理栈复用）；仅当 `scope.hooks.length > 0` 时，向 `disposeEntries` 压入 `{ target, hooks: scope.hooks }`；
   - `boot()` resolve 后，整个 `BootUnit[]`、全部 `create`/`execute` 闭包及 `deps`/`optDeps` 中的 `ServiceDefinition` 引用立即出作用域可被 GC 回收。
3. **停机与回滚路径统一精简**：
   - `disposeEntries` 本身已按拓扑顺序记录，回滚与停机均只需逆序遍历 `disposeEntries.splice(0)`，不再操作 `status`、`bound`、`activeOperation` 或 `prevActive`。

### 4.2 `planner.ts` 与 `observer.ts` 解耦（零循环依赖）

- `planStaticBoot(units: readonly BootUnit[]): readonly BootUnit[]` 回归纯粹的零副作用依赖图校验与拓扑排序函数，**移除对 `observer.ts` 的导入与 `PlannedBootUnit` 包装类型**；
- `observer.ts` 提供 `freezeStaticUnitIdentity(unit)` 与 `buildBootPlanDescriptors(orderedUnits: readonly BootUnit[])`（仅 `import type { BootUnit } from "./planner.ts"`），通过扫描 `orderedUnits` 中的 `ProvideUnit` 构造 `providedRefs` 集合，与原 `providerByRef` 在数学上 100% 等价（拓扑序是原列表置换且已校验无重复）；
- 模块依赖保持严格单向 DAG：`errors` / `phase` / `validate` ← `planner` ← `observer` ← `registry` / `scope` ← `static_runtime` / `dynamic_runtime` ← `host`。

### 4.3 `ServiceRegistry`、`DynamicRuntime` 与 `Host` 同步瘦身

- **`registry.ts`**：
  - `ServiceRegistry` 新增内部只读投影方法 `listServices(): readonly ServiceSnapshot[]`；
  - **严格对齐冻结可见性**：仅在 `currentPhase === "frozen"` 时遍历既有 `byRef` Map 输出冻结的 `{ serviceId, pluginId }[]`；在 `"writable"`（含 `created` / `booting`）与 `"cleared"`（`stopped`）阶段直接返回共享冻结空数组 `EMPTY_SERVICES`，零额外状态且与 `getRequired` / `getOptional` 边界完全一致。
- **`dynamic_runtime.ts`**：
  - 删除 `activeOperation` 字段、`prevActive` 压栈/恢复与 `DynamicRuntimeSnapshot` 包装类型；
  - `inspect()` 精简为 `pluginSnapshots(): readonly DynamicPluginSnapshot[]`（零额外状态，直接投影 `mounted` Map）。
- **`host.ts`**：
  - `host.inspect()` 直接聚合 4 个唯一事实来源，彻底删除 `activeOperation` 合并逻辑：
    ```ts
    inspect(): HostSnapshot {
      return Object.freeze({
        phase: phase.phase(),
        staticPlugins: staticRuntime.pluginIds(),
        services: registry.listServices(),
        dynamicPlugins: dynamicRuntime
          ? dynamicRuntime.pluginSnapshots()
          : EMPTY_DYNAMIC_PLUGINS,
      });
    }
    ```

### 4.4 与 `zero-host-lifecycle/PLAN.md`（`onStart` / `onStop`）的协同收益

先落地本计划后，[zero-host-lifecycle/PLAN.md](../zero-host-lifecycle/PLAN.md) 中最重的几块复杂度将自动消失：
- **不再需要** 10 态 `BootUnitStatus` 与 9 变体 `ActiveOperationSnapshot`；
- **不再需要**在 `HostSnapshot` / `BootUnitSnapshot` 上追加 `startHookCount` / `stopHookCount`；
- `StaticRuntime` 扩展 `onStart` / `onStop` 时，只需对称维护极轻量的 `{ target: StaticUnitIdentity, hooks }` 列表（`start` 完成后即可释放 `startHooks` 列表，`stop` 完成后释放 `stopHooks` 列表，`dispose` 完成后释放 `disposeHooks` 列表），继续保持零 `BootUnit` 闭包滞留；
- 新增事件 `static:start:*` / `static:stop:*` 直接复用同一个 `StaticUnitIdentity` 类型。

---

## 5. 文件改动与测试更新清单

### 5.1 生产源码与契约文档

| 文件 | 改动摘要 |
| --- | --- |
| `packages/zero/src/layer1/observer.ts` | 新增 `StaticUnitIdentity`、`freezeStaticUnitIdentity`、`buildBootPlanDescriptors`；`BootUnitDescriptor` 扩展 `StaticUnitIdentity`；移除 `BootUnitStatus`、`BootUnitSnapshot`、`ActiveOperationSnapshot`、`freezeActiveOperation`；精简 `ServiceSnapshot` 与 `HostSnapshot`；将 `boot:unit:*` 与 `static:dispose:*` 的 `unit` 统一改为 `StaticUnitIdentity` |
| `packages/zero/src/layer1/planner.ts` | 移除对 `observer.ts` 的依赖与 `PlannedBootUnit`；`planStaticBoot` 直接返回 `readonly BootUnit[]` |
| `packages/zero/src/layer1/scope.ts` | 移除重复的 `StaticDisposeUnitTarget`，直接复用 `StaticUnitIdentity` |
| `packages/zero/src/layer1/registry.ts` | 新增 `listServices(): readonly ServiceSnapshot[]`（仅 `"frozen"` 态返回绑定元数据，`"writable"` / `"cleared"` 返回空数组） |
| `packages/zero/src/layer1/static_runtime.ts` | 删除 `TrackedBootUnit`、`trackedUnits`、`staticPluginList`、`activeOperation`、`StaticRuntimeSnapshot`；稳态状态收口为 `staticPluginIds` + `disposeEntries`；`BootUnit` 仅在 `boot()` 局部存活；未配 `onEvent` 时跳过 `BootUnitDescriptor` 构建；提供 `pluginIds()` |
| `packages/zero/src/layer1/dynamic_runtime.ts` | 删除 `activeOperation`、`prevActive` 与 `DynamicRuntimeSnapshot`；提供 `pluginSnapshots()` |
| `packages/zero/src/layer1/host.ts` | 精简 `host.inspect()` 直接聚合 4 处真实数据源；将传给 `DynamicRuntime` 的 `isReservedStaticPluginId` 回调从 `boot()` 词法作用域提升至 `createHost()` 外层，消除 `running` 期对 `boot(staticPlugins)` 入参的闭包滞留；更新类型重导出 |
| `packages/zero/src/layer1/index.ts` | 同步更新类型导出清单（运行时导出不变） |
| `packages/zero/src/layer1/README.md` | 更新 `host.inspect()`、推拉分工原则、原子提交语义、`HostSnapshot` 与 `HostEvent` 契约说明 |
| `doc/plan/zero-host-lifecycle/PLAN.md` | 本计划落地后，同步删减该文档中对 `BootUnitStatus`、`BootUnitSnapshot`、`ActiveOperationSnapshot` 的扩展章节，并将 `static:start:*` / `static:stop:*` 对齐为 `StaticUnitIdentity` |

### 5.2 测试与验证套件

| 测试文件 | 调整内容 |
| --- | --- |
| `packages/zero/test/layer1/inspect_test.ts` | 重写为覆盖新 4 字段 `HostSnapshot` 在全部 5 个阶段的行为测试：重点验证 `booting` 期原子未提交（`staticPlugins` / `services` 为 `[]`）、`running` 期完整稳态与零引用/值泄漏、`shutting_down` 期动态逐个缩减与静态清理后归空、`stopped` 归空、深度冻结与 JSON 序列化 |
| `packages/zero/test/layer1/observer_test.ts` | 移除原 `activeOperation` + `prevActive` 时序测试；断言 `boot:plan` 保留完整 `BootUnitDescriptor`（含 `optDeps.resolved` 私有隔离验证），且 `boot:unit:*` 与 `static:dispose:*` 均携带轻量 `StaticUnitIdentity`（不含 `deps`/`optDeps`） |
| `packages/zero/test/layer1/planner_test.ts` | 适配 `planStaticBoot` 直接返回 `readonly BootUnit[]`；将原 `optDeps.resolved` 描述符投影测试迁移至 `observer_test.ts`（或直接测 `buildBootPlanDescriptors`） |
| `packages/zero/test/layer1/registry_test.ts` | 补充 `listServices()` 在 `"writable"` / `"frozen"` / `"cleared"` 三态的行为与深度冻结断言 |
| `packages/zero/test/layer1/static_runtime_test.ts` | 适配精简后的 `StaticRuntime` 接口（验证 `pluginIds()` 与 `hasPluginId()` 在各阶段一致） |
| `packages/zero/test/layer2/scoped_test.ts` | 调整第 599 行 `snap.bootUnits` 断言（改用 `boot:plan` 事件或 `snap.services` 验证单节点约束） |
| `packages/zero/test/verification/state_machine/oracle.ts` | 移除 `inspectSnap.activeOperation` 与 `inspectSnap.bootUnits` 断言，保留 `phase` / `staticPlugins` / `services` / `dynamicPlugins` 强一致不变量校验 |
| `packages/zero/test/verification/gc/gc_leak_test.ts` | **新增关键回归测试**：验证 `boot()` 完成后处于 **`running` 阶段**时，静态 `create`/`execute` 闭包捕获的大对象与未提供 `optDeps` 令牌即已被 GC 释放（不再滞留到 `shutdown()`） |
| `packages/zero/test/verification/gc/scale_depth_test.ts` | 适配 `planStaticBoot` 直接返回 `readonly BootUnit[]` |
| `packages/zero/test/verification/graph/graph_property_test.ts` | 适配 `planStaticBoot` 直接返回 `readonly BootUnit[]` |
| `packages/zero/test/boundary/zero_dependencies_test.ts` | 复核零外部依赖与运行时导出白名单保持全绿 |

---

## 6. 已确认关键决策记录

| 决策项 | 最终结论 | 决策理由 |
| --- | --- | --- |
| **权衡点 A（异步卡点）** | **不纳入 `inspect()`**（偏向可维护性） | 异步 hang 定位可由 `onEvent`（最后一条 `:start` 事件）与外部看门狗覆盖，内核彻底移除 `ActiveOperationSnapshot` 与 `prevActive` 状态栈 |
| **权衡点 B（静态拓扑常驻）** | **不常驻内存，仅由 `boot:plan` 推出**（偏向可维护性） | `BootUnit` 与 `BootUnitDescriptor` 彻底退出 `running` 期内存；未配置 `onEvent` 时零图描述分配 |
| **确认点 1（`boot:unit:*` 载荷）** | **选项 1A：统一使用 `StaticUnitIdentity`** | 所有执行/清理事件（`boot:unit:*`、`static:dispose:*` 及未来 `static:start:*` / `static:stop:*`）形态完全统一；`BootUnitDescriptor` 仅在 `boot:plan` 出现一次，发射后立刻释放 |
| **确认点 2（内部模块 phase 状态机）** | **选项 2A：保留模块独立自防御边界** | 本次聚焦消除 `BootUnit` 与观测状态膨胀，保持 `StaticRuntime` / `DynamicRuntime` / `ServiceRegistry` / `BootCollector` / `planStaticBoot` 独立可单测，控制改动风险面 |
| **确认点 3（`booting` 期 `inspect()` 语义）** | **选项 3B：纯已提交稳态视角（原子提交）** | `staticPluginIds` 仅在 `boot()` 成功后写入、`registry.listServices()` 仅在 `"frozen"` 态可见；`hasPluginId()` 与 `inspect()` 零分歧、`boot()` 对 `inspect()` 严格原子，彻底贯彻“拉看稳态、推看过程” |

---

## 7. 退出标准（DoD）

1. `bun run lint` 全绿（`fmt --check`、`bun check`、`sheriff verify`、`oxlint --import-plugin -D import/no-cycle --deny-warnings`、`knip-bun --production`）；
2. `bun run test` 全量通过（含 Layer 0/1/2、boundary 与全部 verification 套件，且新增的 **`running` 期 `BootUnit` 闭包 GC 释放测试**通过）；
3. `StaticRuntime` 中不再存在 `TrackedBootUnit`、`trackedUnits`、`BootUnitStatus`、`staticPluginList`、`activeOperation`，且 `planner.ts` 对 `observer.ts` 零依赖；
4. Layer 1 公开文档 `packages/zero/src/layer1/README.md` 与 JSDoc 同步更新，且 [zero-host-lifecycle/PLAN.md](../zero-host-lifecycle/PLAN.md) 同步对齐。
