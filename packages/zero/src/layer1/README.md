# `@escyezi/zero` Layer 1 — 纯内存运行时引擎

Layer 1 是 `@escyezi/zero` 的纯内存运行时宿主引擎，单向依赖 `layer0` 契约原语，保持零外部依赖（不引入第三方包及 `node:*` / `bun:*`）与领域无关性。

Layer 0 只定义无状态、零运行期校验的契约原语（`defineService`、`defineStaticPlugin`、`defineDynamicPlugin`）；**全部运行期校验、静态依赖图规划、异步拓扑装配与回滚、服务绑定表冻结、动态同步热插拔、两段逆序停机与可观测性接口，均收口在 Layer 1**。

---

## 1. 职责与非目标

### 负责什么
1. **入口与契约校验**：收口 Layer 0 省略的全部运行期校验（入参形状、唯一性、`boot.run` 具名与同插件去重、thenable 拦截、非法返回值、上下文撤销门控）。
2. **静态依赖图零副作用规划**：同步收集全部静态插件的 `boot.provide` / `boot.run` 声明，在执行任何工厂前完成缺依赖校验、有效依赖图环检测与确定性拓扑排序。
3. **静态拓扑异步装配与回滚**：按拓扑序串行执行 `create` / `execute`，失败时按逆拓扑 + 单元内 LIFO 异步回滚并终结宿主；全部成功后冻结按 `ServiceDefinition` 对象引用寻址的绑定表。
4. **动态插件同步热插拔**：在 `running` 阶段提供非重入的纯同步 `mount` / `mountAll` / `unmount` 以及只读 `use` / `tryUse`。
5. **两段逆序停机与带归属的错误聚合**：先逆序同步卸载全部动态插件，再按逆拓扑异步释放静态清理钩子，best-effort 执行全部清理并按插件/单元/钩子下标聚合失败详情。
6. **纯数据可观测性**：提供拉模式 `host.inspect()`（深度冻结、JSON 可序列化、不泄露对象引用或实例）与推模式 `createHost({ onEvent, onEventError })`（单通道同步、确定性、故障隔离且严格防重入）。

### 不负责什么
- 不感知文件系统、目录扫描、模块加载、`.zip` 安装或热重载版本隔离（属于上层控制面）。
- 不内置业务开闸生命周期（如 `LifecycleService.start()` / `stop()`）或通用扩展点容器（如 `ScopedMap`）。
- 不内置 Logger、`traceId` / `AsyncLocalStorage`、时钟/时间戳或多播 EventEmitter（遵循外层边界建 trace 与单回调分发）。
- 不支持动态插件依赖图、动态 Service 发布、异步 `mount` 或动态异步 `onDispose`。

---

## 2. 公开 API

```ts
import type {
  DynamicPluginDefinition,
  StaticPluginDefinition,
} from "../layer0/plugin.ts";
import type { ServiceDefinition } from "../layer0/service.ts";
import type { HostEvent, HostOptions, HostSnapshot } from "./observer.ts";
import type { HostPhase } from "./phase.ts";

export interface Host {
  phase(): HostPhase;
  inspect(): HostSnapshot;
  boot(staticPlugins: readonly StaticPluginDefinition[]): Promise<void>;
  mount(plugin: DynamicPluginDefinition): void;
  mountAll(plugins: readonly DynamicPluginDefinition[]): void;
  unmount(plugin: DynamicPluginDefinition): boolean;
  use<T>(service: ServiceDefinition<T>): T;
  tryUse<T>(service: ServiceDefinition<T>): T | undefined;
  mountedPlugins(): readonly DynamicPluginDefinition[];
  shutdown(): Promise<void>;
}

export function createHost(options?: HostOptions): Host;
```

---

## 3. 生命周期状态机与非重入约束

宿主生命周期单调推进，不允许从 `stopped` 复生：

```mermaid
stateDiagram-v2
    [*] --> created
    created --> booting : boot()
    created --> stopped : shutdown()
    booting --> running : 全部静态单元成功，绑定表冻结
    booting --> stopped : 静态装配失败并完成回滚
    running --> shutting_down : shutdown()
    shutting_down --> stopped : 动态逆序卸载 + 静态逆拓扑释放完成
    stopped --> [*]
```

### 各阶段方法可用性矩阵（7 态 × 10 方法）

| 方法 \ 当前态 | `created` | `booting` | `running`（空闲） | `running`（同步插件回调中） | 任意阶段（`onEvent` / `onEventError` 观察者回调中） | `shutting_down` | `stopped` |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `phase()` | 允许 | 允许 | 允许 | 允许 | 允许 | 允许 | 允许 |
| `mountedPlugins()` | 允许（空） | 允许（空） | 允许 | 允许 | 允许 | 允许 | 允许（空） |
| `inspect()` | 允许（空） | 允许（空） | 允许 | 允许 | 允许 | 允许 | 允许（空） |
| `boot()` | 执行装配 | 拒 `INVALID_PHASE` | 拒 `INVALID_PHASE` | 拒 `INVALID_PHASE` | 拒 `REENTRANT_OPERATION` | 拒 `INVALID_PHASE` | 拒 `INVALID_PHASE` |
| `mount()` / `mountAll()` / `unmount()` | 抛 `INVALID_PHASE` | 抛 `INVALID_PHASE` | 执行热插拔 | 抛 `REENTRANT_OPERATION` | 抛 `REENTRANT_OPERATION` | 抛 `INVALID_PHASE` | 抛 `INVALID_PHASE` |
| `use()` / `tryUse()` | 抛 `INVALID_PHASE` | 抛 `INVALID_PHASE` | 读取冻结表 | 读取冻结表 | 抛 `REENTRANT_OPERATION` | 抛 `INVALID_PHASE` | 抛 `INVALID_PHASE` |
| `shutdown()` | 转 `stopped` 并 resolve | 拒 `INVALID_PHASE` | 执行停机 | 拒 `REENTRANT_OPERATION` | 拒 `REENTRANT_OPERATION` | 复用在途 Promise | 幂等 resolve |

> 约定：`boot()` 与 `shutdown()` 的所有错误统一以 **rejected Promise** 返回，不做同步 throw。

### 非重入与观察者守卫约束
- **同步插件回调中**（`running` 期的 `mount` / `mountAll` / `unmount`，含失败回滚与卸载期动态 `onDispose`）：允许 `use` / `tryUse` 读取冻结表，重入变更型方法（`mount` / `mountAll` / `unmount` / `shutdown`）均以 `REENTRANT_OPERATION` 拒绝。
- **观察者回调中**（任意阶段的 `onEvent` / `onEventError`）：**仅允许**纯查看类方法（`phase()`、`mountedPlugins()`、`inspect()`）；禁止 `use()` / `tryUse()`（防止取出可变 Service 实例产生副作用）及全部生命周期变更方法，统一以 `REENTRANT_OPERATION` 拒绝。
- `booting` 与 `shutting_down` 阶段按阶段规则拦截变更与读取方法（报 `INVALID_PHASE`）；`shutting_down` 期间（非观察者回调内）并发或停机期 `onDispose` 回调的 `shutdown()` 调用统一复用同一次在途停机 Promise。
- 静态异步 `onDispose` 回调内禁止 `await host.shutdown()`（复用在途 Promise 会导致自等待死锁）。

---

## 4. 入口校验与运行时约束

所有外部输入在进入内部状态前完成校验并立即快照（`id`、`name`、回调函数、依赖映射等），防止未冻结对象在注册后被篡改：

1. **入参形状校验（统一报 `INVALID_ARGUMENT`）**：
   - `createHost(options?)` 若传入 `options`，必须为非 `null` 非数组对象，`onEvent` / `onEventError` 若传入必须为函数。
   - `boot(staticPlugins)`、`mountAll(plugins)` 的列表参数必须为数组（允许空数组 `[]`）。
   - `service.id`、`plugin.id`、`boot.run(name, spec)` 的 `name` 必须为非空字符串且不含首尾空白。
   - `ServiceDefinition` 必须为非 `null` 对象且 `id` 合法；插件定义必须为非 `null` 对象，具备匹配的 `kind`（`"static"` / `"dynamic"`）、对应函数（`register` / `mount`）及合法 `id`。
   - `boot.provide` / `boot.run` 的 `spec` 必须为非 `null` 对象且包含函数 `create` / `execute`；若传入 `deps` / `optDeps`，必须为普通对象且每个值都是合法 `ServiceDefinition`（省略时执行期为冻结空对象 `{}`）。
   - `onDispose(hook)` 的 `hook` 必须为函数（在注册当下立即校验）。
2. **唯一性约束**：
   - **插件唯一性（`DUPLICATE_PLUGIN`）**：静态插件间禁止重复对象引用或重复 `plugin.id`；动态插件不可重复挂载同一对象引用，且 `plugin.id` 不可与当前活跃的静态或动态插件冲突；动态插件卸载后释放其 `id`。
   - **服务唯一性（`DUPLICATE_SERVICE`）**：同一 `ServiceDefinition` 引用或同一 `service.id` 不可重复 `provide`。
   - **静态任务名唯一性（`DUPLICATE_RUN`）**：同一静态插件内禁止 `boot.run` 重名；不同静态插件间允许使用相同 `name`。
3. **返回值与同步契约**：
   - `boot.provide` 的 `create(ctx)` 返回值（或 Promise resolve 值）禁止为 `undefined`（报 `INVALID_SERVICE_VALUE` 并触发完整回滚）；`boot.run` 忽略返回值。
   - 静态 `register(boot)`、动态 `mount(ctx)`、动态 `onDispose()` 严格同步，返回 thenable 时以 `ASYNC_NOT_SUPPORTED` 拒绝。
4. **上下文撤销（报 `CONTEXT_REVOKED`）**：
   - `BootRegisterContext` 与 `MountContext` 在对应回调返回（含抛错）后立即撤销。
   - `BootContext.onDispose` 在所属 `create` / `execute` settle 后立即撤销（同步返回当下即撤销）；`ctx.deps` / `ctx.optDeps` 为冻结只读快照。
5. **`onDispose` 栈语义**：
   - 同一函数引用重复注册**不去重**，严格按 LIFO 顺序执行相应次数；清理失败记录原始 0-based 注册下标 `hookIndex`。

---

## 5. 静态装配：规划、执行与回滚

1. **图节点与服务唯一性**：
   - 依赖图以每次 `boot.provide(service, spec)` / `boot.run(name, spec)` 调用（Boot Unit）为独立节点，使同一插件内的私有 Service、公开 Service 与启动任务可独立排序与逆序释放。
2. **有效依赖边与私有隔离**：
   - `deps` 按对象引用查找提供者，缺失报 `MISSING_DEPENDENCY`；若存在同 `id` 不同引用的已注册服务，错误消息与 `details.sameIdProviderPluginId` 明确提示原提供插件。
   - `optDeps` 严格按对象引用匹配：已注册则加入有效依赖边参与排序与环检测（`boot:plan` 事件中 `resolved: true`）；未注册（含同名不同引用伪造令牌）则不建边且执行期为 `undefined`（`boot:plan` 事件中 `resolved: false`），保护私有 Service 隔离。
3. **环检测与确定性拓扑序**：
   - 执行任何工厂前完成零副作用依赖图校验；检测到环报 `DEPENDENCY_CYCLE`，`details.cycle` 提供完整闭环路径数组。
   - 无依赖关系的节点严格保持「插件传入顺序 → 插件内注册顺序」。
4. **串行执行、回滚、冻结与即时释放**：
   - 按拓扑序严格串行执行所有单元；任一单元失败即停止后续执行，按严格逆拓扑 + 单元内 LIFO 顺序 best-effort 异步执行全部已注册 `onDispose`，清空内部状态并进入 `stopped`。
   - 全部单元成功后冻结服务绑定表并进入 `running`；启动期 `BootUnit`（含 `create`/`execute` 闭包与依赖令牌引用）立即出作用域释放，运行期仅保留注册了 `onDispose` 的轻量归属标识（`StaticUnitIdentity`）与清理钩子栈。

---

## 6. 动态热插拔、两段停机与可观测性

### 6.1 动态热插拔与停机
- **`mount(plugin)`**：预检后同步调用 `mount(ctx)`；失败时同步 LIFO 回滚该插件已注册的 `onDispose`，不改变已挂载集合。
- **`mountAll(plugins)`**：先零副作用预检整批，再顺序挂载；任一项失败时，先回滚失败项自身，再逆序卸载本批前面已挂载的插件。
- **`unmount(plugin)`**：按对象引用查找，未挂载返回 `false`（不发射卸载事件）；已挂载则发射 `dynamic:unmount:start`、移出已挂载集合、同步 LIFO 清理并发射 `dynamic:unmount:end`。
- **`shutdown()`**：
  - `created` 同步切至 `stopped`（发射 `phase:change`、`shutdown:start`、`shutdown:end`）并 resolve；`stopped` 幂等 resolve（不发事件）；`booting` 拒 `INVALID_PHASE`；`shutting_down` 复用同一次在途 Promise（不发重复事件）。
  - `running` 同步切至 `shutting_down`（先建立 `inFlightShutdown`），依次执行第一段动态同步逆序卸载与第二段静态逆拓扑异步释放，切至 `stopped` 后发射 `shutdown:end`，若有失败按第 7 节聚合抛出。

### 6.2 拉模式 `host.inspect()`
- 在任意阶段安全调用，永不抛错，返回深度冻结且可直接 `JSON.stringify` 的 `HostSnapshot`（`phase`、`staticPlugins`、`services`、`dynamicPlugins`）。
- **已提交稳态原子投影**：`boot()` 对 `inspect()` 严格原子，在 `created` / `booting` 阶段 `staticPlugins` 与 `services` 均为 `[]`；仅在静态装配成功并冻结服务表后可见，进入 `stopped` 后归空以保障 GC。
- 仅暴露字符串 ID 与动态插件清理钩子数量，**绝不暴露 `ServiceDefinition` 对象引用或服务实例**，且内核不为此维护额外的过程状态机。

### 6.3 推模式 `createHost({ onEvent, onEventError })`
- 单通道无状态同步事件流，覆盖：`phase:change`、`boot:start/plan/unit:start/unit:end/rollback:start/rollback:end/end`、`dynamic:mount:start/end`、`dynamic:unmount:start/end`、`static:dispose:start/end`（仅对 `hookCount > 0` 的静态单元触发）、`shutdown:start/end`。
- `boot:plan` 携带完整依赖图描述 `BootUnitDescriptor`（含 `deps`/`optDeps` 与 `resolved`，仅在配置 `onEvent` 时按需构造，发完即弃）；`boot:unit:*` 与 `static:dispose:*` 统一携带轻量 `StaticUnitIdentity`（不含 `deps`/`optDeps`）。
- 返回值被忽略（绝不 `await`），`onEvent` 抛错转交 `onEventError`（若后者也抛错则静默隔离），事件对象深度冻结且不内置时间戳。

---

## 7. 通用错误体系与清理错误聚合

### 7.1 `ZeroError<C>` 与 `ZeroErrorDetails<C>`

```ts
export type ZeroErrorCode =
  | "INVALID_ARGUMENT"
  | "INVALID_SERVICE_VALUE"
  | "ASYNC_NOT_SUPPORTED"
  | "INVALID_PHASE"
  | "REENTRANT_OPERATION"
  | "CONTEXT_REVOKED"
  | "DUPLICATE_PLUGIN"
  | "DUPLICATE_SERVICE"
  | "DUPLICATE_RUN"
  | "MISSING_DEPENDENCY"
  | "DEPENDENCY_CYCLE"
  | "SERVICE_NOT_FOUND"
  | "DISPOSE_FAILED"
  | "ROLLBACK_FAILED";

export type DisposeFailure = DynamicDisposeFailure | StaticDisposeFailure;

export interface ZeroErrorOptions<C extends ZeroErrorCode = ZeroErrorCode> {
  readonly cause?: unknown;
  readonly details?: ZeroErrorDetails<C>;
}

export class ZeroError<C extends ZeroErrorCode = ZeroErrorCode> extends Error {
  readonly code: C;
  readonly details?: ZeroErrorDetails<C>;

  constructor(code: C, message: string, options?: ZeroErrorOptions<C>);

  is<K extends ZeroErrorCode>(code: K): this is ZeroError<K>;
}
```

- `ZeroError` 顶层只保留通用字段（`name` / `message` / `cause` / `code` / `details`）与类型守卫 `is(code)`；全部 14 个错误码的结构化上下文统一收口进 `details`（防御性拷贝并深度冻结）。
- `DISPOSE_FAILED` 与 `ROLLBACK_FAILED` 的 `details` 携带 `{ operation, failures: readonly DisposeFailure[] }`，每条 `DisposeFailure` 明确标注 `stage`（`"dynamic"` | `"static"`）、`pluginId`、（静态）`unitKind` / `serviceId` / `runName` / `unitLabel`、`hookIndex` 与原始 `error`。

### 7.2 清理错误聚合规则

| 场景 | 清理无错误 | 清理出现 1 个或多个错误 |
| --- | --- | --- |
| 纯清理操作（`shutdown()` / `unmount()`） | 正常返回 | 抛出 `ZeroError("DISPOSE_FAILED", message, { cause: failures[0].error, details: { operation, failures } })` |
| 失败触发回滚（`boot()` / `mount()` / `mountAll()`） | **原样抛出主错误**（不额外包装） | 抛出 `ZeroError("ROLLBACK_FAILED", message, { cause: primaryError, details: { operation, failures } })` |

---

## 8. 导出边界与核心设计取舍

### 导出边界
- `packages/zero/src/layer1/index.ts` 是 Layer 1 唯一公开门面，运行时仅导出 `ZeroError` 与 `createHost`（其余全部为 `type`-only），由包根 `src/index.ts` 与 Layer 0、Layer 2 一并汇总对外暴露。
- `dynamic_runtime.ts`、`observer.ts`、`phase.ts`、`planner.ts`、`registry.ts`、`scope.ts`、`static_runtime.ts`、`validate.ts` 及 `errors.ts` / `host.ts` 内部辅助函数均为模块私有实现，由 Sheriff Barrel 封装规则禁止任何跨层深导。

### 核心设计取舍
- **宿主实例一次性单调生命周期**：`boot()` 任一环节失败（含预检）即回滚并进入 `stopped`，避免半初始化状态复用。
- **不新增 `host.has()` / `host.replace()`**：因 `create()` 已禁止返回 `undefined`，`host.tryUse(svc) !== undefined` 精确等价于 `has()`；动态热替换策略交由上层控制面按业务编排。
- **不内置 `AbortSignal` / `traceId` / 时钟**：保持纯内存核心极简与事件确定性；调用边界的 `AsyncLocalStorage` 上下文可自动穿透所有同步与串行异步回调。
