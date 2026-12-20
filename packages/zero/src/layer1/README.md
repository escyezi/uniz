# `@escyezi/zero` Layer 1 — 纯内存运行时引擎

Layer 1 是 `@escyezi/zero` 的纯内存运行时宿主引擎，单向依赖 `layer0` 契约原语，保持零外部依赖（不引入第三方包及 `node:*` / `bun:*`）与领域无关性。

Layer 0 只定义无状态、零运行期校验的契约原语（`defineService`、`defineStaticPlugin`、`defineDynamicPlugin`）；**全部运行期校验、静态依赖图规划、异步拓扑装配与回滚、服务绑定表冻结、动态同步热插拔、原生运行期开闸（`start`）与三段逆序停机（`shutdown`）、`AbortSignal` 取消透传以及可观测性接口，均收口在 Layer 1**。

---

## 1. 职责与非目标

### 负责什么
1. **入口与契约校验**：收口 Layer 0 省略的全部运行期校验（入参形状、唯一性、`boot.run` 具名与同插件去重、thenable 拦截、非法返回值、`AbortSignal` 品牌校验、上下文撤销门控）。
2. **静态依赖图零副作用规划**：同步收集全部静态插件的 `boot.provide` / `boot.run` 声明，在执行任何工厂前完成缺依赖校验、有效依赖图环检测与确定性拓扑排序。
3. **静态拓扑异步装配与回滚**：按拓扑序串行执行 `create` / `execute`，失败时按逆拓扑 + 单元内 LIFO 异步回滚 `onDispose` 并终结宿主；全部成功后冻结按 `ServiceDefinition` 对象引用寻址的绑定表并进入 `"booted"`。
4. **动态插件同步热插拔**：在 `"booted"` 与 `"running"` 阶段提供非重入的纯同步 `mount` / `mountAll` / `unmount`，并在 `"booted"` / `"starting"` / `"running"` 阶段提供只读 `use` / `tryUse`。
5. **原生运行期开闸与三段逆序停机**：提供可选的 `host.start(options?)`（按静态拓扑序 + 单元内 FIFO 执行 `onStart(signal)`，支持启动失败 3 段回滚与 `shutdown()` 并发中断），以及三段逆序 `host.shutdown(options?)`（Stage 1 逆拓扑 `onStop(signal)` → Stage 2 逆序同步卸载动态插件 → Stage 3 逆拓扑异步 `onDispose`），best-effort 执行全部清理并按阶段/插件/单元/钩子下标聚合失败详情。
6. **纯数据可观测性**：提供拉模式 `host.inspect()`（已提交稳态原子投影、深度冻结、JSON 可序列化、不泄露对象引用或实例）与推模式 `createHost({ onEvent, onEventError })`（单通道无状态同步事件流、确定性、故障隔离且严格防重入）。

### 不负责什么
- 不感知文件系统、目录扫描、模块加载、`.zip` 安装、进程信号（`SIGINT` / `SIGTERM`）或热重载版本隔离（属于上层宿主控制面）。
- 不内置通用扩展点容器（`ScopedMap` / `Pipeline` / `EventBus` 位于 `src/layer2/`）。
- 不内置 Logger、`traceId` / `AsyncLocalStorage`、时钟/时间戳或多播 EventEmitter（遵循外层边界建 trace 与单回调分发）。
- 不支持动态插件依赖图、动态 Service 发布、异步 `mount` 或动态异步 `onStart` / `onStop` / `onDispose`。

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

export interface HostStartOptions {
  /** Optional cancellation/timeout signal merged into the `AbortSignal` passed to `onStart(signal)`. */
  readonly signal?: AbortSignal;
}

export interface HostShutdownOptions {
  /** Optional cancellation/timeout signal passed to `onStop(signal)`. */
  readonly signal?: AbortSignal;
}

export interface Host {
  phase(): HostPhase;
  inspect(): HostSnapshot;
  boot(staticPlugins: readonly StaticPluginDefinition[]): Promise<void>;
  start(options?: HostStartOptions): Promise<void>;
  mount(plugin: DynamicPluginDefinition): void;
  mountAll(plugins: readonly DynamicPluginDefinition[]): void;
  unmount(plugin: DynamicPluginDefinition): boolean;
  use<T>(service: ServiceDefinition<T>): T;
  tryUse<T>(service: ServiceDefinition<T>): T | undefined;
  mountedPlugins(): readonly DynamicPluginDefinition[];
  shutdown(options?: HostShutdownOptions): Promise<void>;
}

export function createHost(options?: HostOptions): Host;
```

---

## 3. 生命周期状态机与非重入约束

宿主生命周期为 7 态单调推进，不允许从 `stopped` 复生：

```mermaid
stateDiagram-v2
    [*] --> created
    created --> booting : boot()
    created --> stopped : shutdown()
    booting --> booted : 静态装配成功，绑定表冻结
    booting --> stopped : 静态装配失败并完成回滚
    booted --> starting : start()
    booted --> shutting_down : shutdown()（跳过 onStop，执行动态卸载 + 静态 onDispose）
    starting --> running : 全部 onStart 完成
    starting --> shutting_down : onStart 失败 / 外部 signal 中止 / shutdown() 中断
    running --> shutting_down : shutdown()（完整 3 段停机：onStop -> 动态卸载 -> onDispose）
    shutting_down --> stopped : 停机与清理完成
    stopped --> [*]
```

### 各阶段方法可用性矩阵（9 态 × 11 方法）

| 方法 \ 当前态 | `created` | `booting` | `booted`（空闲） | `booted`（同步插件回调中） | `starting` | `running`（空闲） | `running`（同步插件回调中） | `shutting_down` | `stopped` |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `phase()` / `inspect()` / `mountedPlugins()` | 允许 | 允许 | 允许 | 允许 | 允许 | 允许 | 允许 | 允许 | 允许 |
| `boot()` | 执行装配 | 拒 `INVALID_PHASE` | 拒 `INVALID_PHASE` | 拒 `INVALID_PHASE` | 拒 `INVALID_PHASE` | 拒 `INVALID_PHASE` | 拒 `INVALID_PHASE` | 拒 `INVALID_PHASE` | 拒 `INVALID_PHASE` |
| `start()` | 拒 `INVALID_PHASE` | 拒 `INVALID_PHASE` | **执行开闸** | 拒 `REENTRANT_OPERATION` | 拒 `INVALID_PHASE` | 拒 `INVALID_PHASE` | 拒 `INVALID_PHASE` | 拒 `INVALID_PHASE` | 拒 `INVALID_PHASE` |
| `mount()` / `mountAll()` / `unmount()` | 抛 `INVALID_PHASE` | 抛 `INVALID_PHASE` | **允许** | 抛 `REENTRANT_OPERATION` | 抛 `INVALID_PHASE` | **允许** | 抛 `REENTRANT_OPERATION` | 抛 `INVALID_PHASE` | 抛 `INVALID_PHASE` |
| `use()` / `tryUse()` | 抛 `INVALID_PHASE` | 抛 `INVALID_PHASE` | **允许** | **允许** | **允许** | **允许** | **允许** | 抛 `INVALID_PHASE` | 抛 `INVALID_PHASE` |
| `shutdown()` | 转 `stopped` | 拒 `INVALID_PHASE` | **2 段停机** | 拒 `REENTRANT_OPERATION` | **中止启动并 3 段停机** | **3 段停机** | 拒 `REENTRANT_OPERATION` | 复用在途 Promise | 幂等 resolve |

> 约定：`boot()`、`start()` 与 `shutdown()` 的所有错误统一以 **rejected Promise** 返回，绝不做同步 throw。

### 非重入、观察者守卫与死锁警示
- **同步插件回调与前置校验守卫中**（`booted` / `running` 期的同步 `mount` / `mountAll` / `unmount`、`use` / `tryUse` 描述符校验，以及 `start(options)` / `shutdown(options)` 校验期持有 `syncBusy`）：允许 `use` / `tryUse` 读取冻结表；重入变更型方法（含恶意 `options.signal` getter 重入 `boot()` / `start()` / `shutdown()` / `mount()`）均以 `REENTRANT_OPERATION` 拒绝。
- **观察者回调中**（任意阶段的 `onEvent` / `onEventError`）：**仅允许**纯查看类方法（`phase()`、`mountedPlugins()`、`inspect()`）；禁止 `use()` / `tryUse()` 及全部生命周期变更方法，统一以 `REENTRANT_OPERATION` 拒绝。
- **`onStart` / `onStop` / `onDispose` 禁止 `await host.shutdown()`**：
  - 在 `onStart` 内调用 `await host.shutdown()` 会等待当前 `onStart` 自身 settle，构成自等待死锁；
  - 在 `onStop` / 静态 `onDispose` 内调用 `await host.shutdown()` 会复用当前在途停机 Promise，同样构成自等待死锁。
- 进入 `shutting_down` 后 `host.use()` / `host.tryUse()` 立即关闭（抛 `INVALID_PHASE`），但 `boot` / `mount` 阶段已捕获的静态服务引用与动态插件能力在 Stage 1 `onStop` 排空期间全程存活。

---

## 4. 入口校验与运行时约束

所有外部输入在进入内部状态前完成校验并立即快照（`id`、`name`、回调函数、依赖映射、`signal` 等），防止未冻结对象在注册后被篡改：

1. **入参形状校验（统一报 `INVALID_ARGUMENT`）**：
   - `createHost(options?)` 若传入 `options`，必须为非 `null` 非数组对象，`onEvent` / `onEventError` 若传入必须为函数。
   - `start(options?)` 与 `shutdown(options?)` 在所有非拒绝阶段均执行**零副作用前置校验**（在 `syncBusy` 守卫下）：`options` 若传入须为非 `null` 非数组对象；单次读取 `options.signal`（若 getter 抛错，以 rejected Promise 原样透传且不改变 `HostPhase`）；`signal` 非 `undefined` 时须满足 `signal instanceof AbortSignal` 且通过 `AbortSignal.prototype.aborted` 原型访问器内部槽品牌校验（拦截 `Object.create(AbortSignal.prototype)` 及自有属性遮蔽伪造）。
   - `boot(staticPlugins)`、`mountAll(plugins)` 的列表参数必须为数组（允许空数组 `[]`）。
   - `service.id`、`plugin.id`、`boot.run(name, spec)` 的 `name` 必须为非空字符串且不含首尾空白。
   - `ServiceDefinition` 必须为非 `null` 对象且 `id` 合法；插件定义必须为非 `null` 对象，具备匹配的 `kind`（`"static"` / `"dynamic"`）、对应函数（`register` / `mount`）及合法 `id`。
   - `boot.provide` / `boot.run` 的 `spec` 必须为非 `null` 对象且包含函数 `create` / `execute`；若传入 `deps` / `optDeps`，必须为普通对象且每个值都是合法 `ServiceDefinition`（省略时执行期为冻结空对象 `{}`）。
   - `onStart(hook)`、`onStop(hook)`、`onDispose(hook)` 的 `hook` 必须为函数（在注册当下立即校验）。
2. **唯一性约束**：
   - **插件唯一性（`DUPLICATE_PLUGIN`）**：静态插件间禁止重复对象引用或重复 `plugin.id`；动态插件不可重复挂载同一对象引用，且 `plugin.id` 不可与当前活跃的静态或动态插件冲突；动态插件卸载后释放其 `id`。
   - **服务唯一性（`DUPLICATE_SERVICE`）**：同一 `ServiceDefinition` 引用或同一 `service.id` 不可重复 `provide`。
   - **静态任务名唯一性（`DUPLICATE_RUN`）**：同一静态插件内禁止 `boot.run` 重名；不同静态插件间允许使用相同 `name`。
3. **返回值与同步契约**：
   - `boot.provide` 的 `create(ctx)` 返回值（或 Promise resolve 值）禁止为 `undefined`（报 `INVALID_SERVICE_VALUE` 并触发完整回滚）；`boot.run` 忽略返回值。
   - 静态 `register(boot)`、动态 `mount(ctx)`、动态 `onDispose()` 严格同步，返回 thenable 时以 `ASYNC_NOT_SUPPORTED` 拒绝。
4. **上下文撤销（报 `CONTEXT_REVOKED`）**：
   - `BootRegisterContext` 与 `MountContext` 在对应回调返回（含抛错）后立即撤销。
   - `BootContext` 的 `onStart` / `onStop` / `onDispose` 在所属 `create` / `execute` settle 后统一撤销并断开内部数组引用槽（滞留已撤销 `BootContext` 不会钉住钩子闭包）；`ctx.deps` / `ctx.optDeps` 为冻结只读快照。
5. **钩子非去重栈/队列语义**：
   - 同一函数引用重复注册到 `onStart` / `onStop` / `onDispose` 均**不去重**：`onStart` 按注册序（FIFO）执行相应次数，`onStop` 与 `onDispose` 严格按逆序（LIFO）执行相应次数；清理失败记录原始 0-based 注册下标 `hookIndex`。

---

## 5. 静态装配：规划、执行、回滚与生命周期

1. **图节点与服务唯一性**：
   - 依赖图以每次 `boot.provide(service, spec)` / `boot.run(name, spec)` 调用（Boot Unit）为独立节点，使同一插件内的私有 Service、公开 Service 与启动任务可独立排序、启动与逆序停机释放。
2. **有效依赖边与私有隔离**：
   - `deps` 按对象引用查找提供者，缺失报 `MISSING_DEPENDENCY`；若存在同 `id` 不同引用的已注册服务，错误消息与 `details.sameIdProviderPluginId` 明确提示原提供插件。
   - `optDeps` 严格按对象引用匹配：已注册则加入有效依赖边参与排序与环检测（`boot:plan` 事件中 `resolved: true`）；未注册（含同名不同引用伪造令牌）则不建边且执行期为 `undefined`（`boot:plan` 事件中 `resolved: false`），保护私有 Service 隔离。
3. **环检测与确定性拓扑序**：
   - 执行任何工厂前完成零副作用依赖图校验；检测到环报 `DEPENDENCY_CYCLE`，`details.cycle` 提供完整闭环路径数组。
   - 无依赖关系的节点严格保持「插件传入顺序 → 插件内注册顺序」。
4. **串行执行、回滚、冻结与三段 GC 释放**：
   - `boot()` 按拓扑序严格串行执行所有单元；任一单元失败即停止后续执行，按严格逆拓扑 + 单元内 LIFO 顺序 best-effort 异步执行全部已注册 `onDispose`（不触发 `onStop`），清空内部状态并进入 `stopped`。
   - `boot()` 成功后冻结服务绑定表并进入 `booted`；启动期 `BootUnit`（含 `create`/`execute` 闭包与依赖令牌引用）立即释放。
   - `start()` 入口移交生命周期条目所有权，完成后立即释放全部 `onStart` 钩子、启动信号与内部 `AbortController`；`shutdown()` 完成后释放全部 `onStop` / `onDispose`、信号与服务引用。

---

## 6. 动态热插拔、`start()`、三段停机与可观测性

### 6.1 动态热插拔
- **`mount(plugin)`**（`booted` / `running`）：预检后同步调用 `mount(ctx)`；失败时同步 LIFO 回滚该插件已注册的 `onDispose`，不改变已挂载集合。
- **`mountAll(plugins)`**（`booted` / `running`）：先零副作用预检整批，再顺序挂载；任一项失败时，先回滚失败项自身，再逆序卸载本批前面已挂载的插件。
- **`unmount(plugin)`**（`booted` / `running`）：按对象引用查找，未挂载返回 `false`（不发射卸载事件）；已挂载则发射 `dynamic:unmount:start`、移出已挂载集合、同步 LIFO 清理并发射 `dynamic:unmount:end`。

### 6.2 `start(options?)` 与启动中断/回滚契约
- **正常执行**：按拓扑序遍历注册了 `onStart` 或 `onStop` 的静态单元；进入每个单元时即记录其 `onStop` 钩子（含无 `onStart` 的被动排空单元），随后按 FIFO 串行执行其 `onStart(signal)`；全部完成后切至 `"running"` 并发射 `start:end { ok: true }`。
- **启动失败或外部 `options.signal` 中止（未被 `shutdown()` 抢占）**：
  - `onStart` 退出即刻解除 `options.signal` 桥接监听并锁定主错误归因（外部信号中止归一化为 `ZeroError("START_ABORTED", ..., { cause, details: { reason: "signal" } })`，钩子抛错原样保留）；
  - 切至 `"shutting_down"`，发射 `start:rollback:start`，以 `reason: "rollback"` 依次 best-effort 执行 3 段清理：已进入单元（含当前失败单元）`onStop(freshSignal)` → 动态卸载 → 静态 `onDispose` → 发射 `start:rollback:end` → 切至 `"stopped"` → 发射 `start:end`；
  - 清理无错原样透传主错误，清理有错报 `ZeroError("ROLLBACK_FAILED", ..., { details: { operation: "start()", failures } })`；回滚期间若有外部并发 `host.shutdown()` 加入，惰性创建共享 `inFlightShutdown`（不重复发 `shutdown:start`/`shutdown:end`），仅按清理结果 resolve 或报 `DISPOSE_FAILED`。
- **`starting` 期间被 `host.shutdown({ signal })` 中断（含微任务间隙）**：
  - `shutdown()` 同步校验参数、建立 `inFlightShutdown`、切至 `"shutting_down"` 并在观察者守卫之外中止启动信号；
  - 等待当前在途的单个 `onStart` 钩子 settle 后跳过剩余钩子与后续单元，发射 `shutdown:start { fromPhase: "starting", ... }` 并执行完整 3 段停机（`reason: "shutdown"`）；
  - 切至 `"stopped"` 后依次发射 `start:end` → `shutdown:end` 并结算两个 Promise：`start()` 恒以 `ZeroError("START_ABORTED", ..., { details: { reason: "shutdown" } })` reject（若在途钩子抛出独立错误则附带 `cause`，调用 `signal.throwIfAborted()` 无自引用），`shutdown()` 按 3 段清理结果 resolve 或报 `DISPOSE_FAILED`。
  - 边界说明：若某 `onStart` 已先因业务错误失败并发射了携带原始错误的 `static:start:end`，而 `shutdown()` 紧接着在 `start()` 进入回滚前的微任务间隙抢先切入，则仍按“`shutdown()` 抢占优先”收敛——`start()` 与 `start:end` 报 `START_ABORTED`（原始错误置于 `cause`），已发射的 `static:start:end` 保留事件发生时的原始错误。

### 6.3 `shutdown(options?)` 三段停机
- **`created`**：校验通过后同步切至 `"stopped"`（发射 `phase:change`、`shutdown:start`、`shutdown:end`）并 resolve。
- **`stopped`**：校验通过后幂等 resolve（不发事件）。
- **`booting`**：拒 `INVALID_PHASE`。
- **`shutting_down`**：校验通过后复用（或惰性创建）同一次在途 `inFlightShutdown`（不替换进行中的停机 `signal`，不发重复事件）。
- **`booted`**：跳过 Stage 1 `onStop`，执行 Stage 2 动态逆序卸载 + Stage 3 静态逆拓扑 `onDispose`。
- **`running`**：执行完整 3 段逆序停机（Stage 1 `onStop(stopSignal)` → Stage 2 动态逆序卸载 → Stage 3 静态逆拓扑 `onDispose`）。
- 传入已中止的 `options.signal` **绝不跳过**任何 `onStop`、动态卸载或静态 `onDispose`，仅通知 `onStop(signal)` 快速收尾；未传 `signal` 时每次按需创建全新 `AbortSignal`。

### 6.4 拉模式 `host.inspect()`（7 态稳态投影）
- 在任意阶段安全调用，永不抛错，返回深度冻结且可直接 `JSON.stringify` 的 `HostSnapshot`（`phase`、`staticPlugins`、`services`、`dynamicPlugins`），绝不暴露 `ServiceDefinition` 对象引用或服务实例。

| 字段 | `created` / `booting` | `booted` | `starting` | `running` | `shutting_down` | `stopped` |
| --- | --- | --- | --- | --- | --- | --- |
| `phase` | `"created"` / `"booting"` | `"booted"` | `"starting"` | `"running"` | `"shutting_down"` | `"stopped"` |
| `staticPlugins` | `[]`（原子未提交） | 全部静态插件 ID | 全部静态插件 ID | 全部静态插件 ID | 保持至 Stage 3 静态清理结束 | `[]` |
| `services` | `[]`（未冻结） | 全部已冻结服务 | 全部已冻结服务 | 全部已冻结服务 | 保持至 Stage 3 `registry.clear()` | `[]` |
| `dynamicPlugins` | `[]` | 当前已挂载动态插件 | 保持不变 | 当前已挂载动态插件 | Stage 1（`onStop`）**保持完整挂载**；Stage 2 逐个缩减；Stage 3 为 `[]` | `[]` |

### 6.5 推模式 `createHost({ onEvent, onEventError })`
- 单通道无状态同步事件流，覆盖：
  - `phase:change`
  - `boot:start` / `boot:plan` / `boot:unit:start` / `boot:unit:end`（含 `startHookCount` / `stopHookCount` / `disposeHookCount`） / `boot:rollback:start` / `boot:rollback:end` / `boot:end`
  - `start:start`（`unitCount` 严格统计 `startHooks.length > 0` 单元数） / `static:start:start` / `static:start:end` / `start:rollback:start` / `start:rollback:end` / `start:end`
  - `static:stop:start` / `static:stop:end`（仅 `stopHooks.length > 0` 触发）
  - `dynamic:mount:start` / `dynamic:mount:end` / `dynamic:unmount:start` / `dynamic:unmount:end`
  - `static:dispose:start` / `static:dispose:end`（仅 `disposeHookCount > 0` 触发）
  - `shutdown:start`（含 `fromPhase`、`staticStopUnitCount`、`dynamicCount`、`staticDisposeUnitCount`） / `shutdown:end`
- `boot:plan` 携带完整依赖图描述 `BootUnitDescriptor`（含 `deps`/`optDeps` 与 `resolved`，仅在配置 `onEvent` 时按需构造，发完即弃）；其余静态单元事件统一携带轻量 `StaticUnitIdentity`。
- 返回值被忽略（绝不 `await`），`onEvent` 抛错转交 `onEventError`（若后者也抛错则静默隔离），事件对象（含 `failures` 列表）深度冻结且不内置时间戳。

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
  | "START_ABORTED"
  | "DISPOSE_FAILED"
  | "ROLLBACK_FAILED";

export type DisposeFailure =
  | StaticStopFailure
  | DynamicDisposeFailure
  | StaticDisposeFailure;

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

- `ZeroError` 顶层只保留通用字段（`name` / `message` / `cause` / `code` / `details`）与类型守卫 `is(code)`；全部 15 个错误码的结构化上下文统一收口进 `details`（防御性拷贝并深度冻结）。
- `START_ABORTED` 的 `details` 为 `{ readonly reason: "shutdown" | "signal" }`。
- `DISPOSE_FAILED` 与 `ROLLBACK_FAILED` 的 `details` 携带 `{ operation, failures: readonly DisposeFailure[] }`，每条 `DisposeFailure` 明确标注 `stage`（`"stop"` | `"dynamic"` | `"static"`）、`pluginId`、（静态）`unitKind` / `serviceId` / `runName` / `unitLabel`、`hookIndex` 与原始 `error`。

### 7.2 清理错误聚合规则

| 场景 | 清理无错误 | 清理出现 1 个或多个错误 |
| --- | --- | --- |
| 纯清理操作（`shutdown()` / `unmount()`） | 正常返回 | 抛出 `ZeroError("DISPOSE_FAILED", message, { cause: failures[0].error, details: { operation, failures } })` |
| 失败触发回滚（`boot()` / `start()` / `mount()` / `mountAll()`） | **原样抛出主错误**（不额外包装） | 抛出 `ZeroError("ROLLBACK_FAILED", message, { cause: primaryError, details: { operation, failures } })` |

---

## 8. 导出边界与核心设计取舍

### 导出边界
- `packages/zero/src/layer1/index.ts` 是 Layer 1 唯一公开门面，运行时仅导出 `ZeroError` 与 `createHost`（其余全部为 `type`-only），由包根 `src/index.ts` 与 Layer 0、Layer 2 一并汇总对外暴露。
- `dynamic_runtime.ts`、`observer.ts`、`phase.ts`、`planner.ts`、`registry.ts`、`scope.ts`、`start_cancellation.ts`、`static_runtime.ts`、`validate.ts` 及 `errors.ts` / `host.ts` 内部辅助函数均为模块私有实现，由 Sheriff Barrel 封装规则禁止任何跨层深导。

### 核心设计取舍
- **宿主实例一次性单调生命周期**：`boot()` 或 `start()` 任一环节失败即回滚并进入 `stopped`，避免半初始化或半启动状态复用。
- **不新增 `host.has()` / `host.replace()`**：因 `create()` 已禁止返回 `undefined`，`host.tryUse(svc) !== undefined` 精确等价于 `has()`；动态热替换策略交由上层控制面按业务编排。
- **透传 Web 标准 `AbortSignal`，不内置时钟 / `traceId` / 进程信号**：`start()` 与 `shutdown()` 仅接收可选 Web 标准 `AbortSignal` 驱动取消与快速收尾，不引入定时器或 `node:process` 依赖，保持纯内存确定性核心；运行基线面向最新 Bun 等支持 ES2024 与现代 WHATWG Web 标准（含 `Promise.withResolvers` 与 `AbortSignal.any`）的环境，不维护旧运行时降级分支；调用边界的 `AsyncLocalStorage` 上下文可自动穿透所有同步与串行异步回调。
