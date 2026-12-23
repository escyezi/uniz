# Zero 统一插件模型提案（第二稿）

历史讨论稿，以 `uniz` 的 `0ca17ed` 为基线。本文保留当时的 `PluginInput` 和卸载句柄方案。最终实现使用 `PluginDefinition` 和 `host.unmount(pluginId)`，详见[迁移记录](../plan/zero-unified-plugin/REPORT.md)与 [Zero Host](../../packages/zero/src/layer1/README.md)。

**插件 ID 只在 `manifest.json` 中声明。`plugin.ts` 只默认导出同步函数 `register(r)`。** 调用方将清单中的 ID 和入口函数组装为 `PluginInput`，交给 Zero Host。Zero 只接收内存数据，无需读取文件或解析清单。

插件通过 `register` 声明服务、任务和扩展。服务和任务共用一张依赖图。扩展在服务绑定冻结后同步挂载。只有本次注册全部由扩展组成的插件才获得独立卸载句柄。

Layer 1 中，Host 决定何时提交或回滚，`PluginRegistry` 保存已提交的插件记录。`UnitRuntime` 执行服务与任务，`MountRuntime` 同步执行扩展及其清理。两者可以处理同一个插件的不同声明，具体分工见第 5 节。

## 1. 三种声明

| 入口 | 适用场景 | 执行时机 | 清理归属 |
| --- | --- | --- | --- |
| `r.service(token, spec)` | 创建可供其他单元依赖的服务 | 按拓扑序执行 `create`，绑定返回值 | 服务单元 |
| `r.task(name, spec)` | 需要显式依赖、异步装配或启停钩子，无需发布服务 | 按拓扑序执行 `execute` | 任务单元 |
| `r.ext(hook)` | 服务绑定冻结后同步添加命令、中间件或监听器 | 初始挂载或运行期挂载 | 插件本次挂载的同步清理栈 |

`service` 和 `task` 都能声明 `deps` / `optDeps`，登记 `onStart`、`onStop` 和 `onDispose`。任务名在插件内唯一，用于查重和诊断。依赖边只指向服务令牌。

**同一项能力可以通过 `task` 或 `ext` 注册。** 需要在执行任何工厂前检查依赖，选 `task`。需要等全部服务绑定后再写入、在释放任何服务前撤下，选 `ext`。若两项要求同时存在，可以由使用这些服务的启动单元显式声明依赖，再由 `ext` 发布能力。只在 `ext` 内通过 `ctx.use()` 查找的服务，到挂载时才检查。

### 1.1 插件入口只声明行为

下面的两个插件共享一份命令注册表。清单中的插件 ID 分别是 `core` 和 `counter`。`ping` 是计数器提供的命令名。

```ts
// shared/commands.ts
import { defineKeyedRegistry } from "@escyezi/zero";

export const commands = defineKeyedRegistry<string, () => string>("commands");
```

```ts
// plugins/core/plugin.ts
import { defineService, type Registrar } from "@escyezi/zero";
import { commands } from "../../shared/commands.ts";

const greeting = defineService<string>("greeting");

export default function register(r: Registrar) {
  commands.attach(r);
  r.service(greeting, { create: () => "你好" });

  r.task("help", {
    deps: { commands: commands.service },
    execute(ctx) {
      const registry = ctx.deps.commands;
      registry.register(ctx, "help", () => registry.keys().join(","));
    },
  });

  r.ext((ctx) => {
    const text = ctx.use(greeting);
    commands.register(ctx, "hello", () => text);
  });
}
```

```ts
// plugins/counter/plugin.ts
import type { Registrar } from "@escyezi/zero";
import { commands } from "../../shared/commands.ts";

export default function register(r: Registrar) {
  let count = 0;
  r.ext((ctx) => commands.register(ctx, "ping", () => String(++count)));
}
```

### 1.2 调用方把清单 ID 与入口函数配对

下面用静态导入展示 Zero 的输入边界。清单只在调用方出现，Host 在执行任何注册函数前就能校验整批插件身份。

```ts
// main.ts
import { createHost, type PluginInput } from "@escyezi/zero";
import { commands } from "./shared/commands.ts";
import coreManifest from "./plugins/core/manifest.json" with { type: "json" };
import registerCore from "./plugins/core/plugin.ts";
import counterManifest from "./plugins/counter/manifest.json" with { type: "json" };
import registerCounter from "./plugins/counter/plugin.ts";

const core: PluginInput = { id: coreManifest.id, register: registerCore };
const counter: PluginInput = { id: counterManifest.id, register: registerCounter };
const host = createHost();
const handles = await host.boot([core, counter]);

try {
  await host.start();
  const registry = host.use(commands.service);
  const first = handles[0]!;            // 只有 counter 获得句柄
  first.pluginId;                       // "counter"
  registry.ownerOf("ping");             // "counter"
  registry.require("help")();           // "help,hello,ping"
  registry.require("ping")();           // "1"
  registry.require("ping")();           // "2"

  host.unmount(first);                  // true
  registry.require("help")();           // "help,hello"
  const second = host.mount(counter);
  host.unmount(first);                  // false，旧句柄已失效
  registry.require("ping")();           // "1"，重新注册产生新状态
  host.unmount(second);                 // true
} finally {
  await host.shutdown();
}
```

- `commands.attach(r)` 通过 `r.service` 声明注册表。`help` 任务通过实例的 `register(scope, key, value)` 写入，`BootContext` 提供清理作用域。它在每次调用时读取当前命令，能看到后续挂载和卸载。
- `hello` 通过蓝图的 `register(ctx, key, value)` 写入，`MountContext` 负责查找服务和登记清理。`core` 只有一个身份，不能单独卸载 `hello`。
- 正常停机时先撤下仍挂载的扩展，再按逆拓扑释放启动单元。`hello` 在挂载清理时撤下，`help` 在任务清理时撤下。

## 2. 公开契约

### 2.1 Layer 0 定义插件入口

以下类型使用 [context.ts](../../packages/zero/src/layer0/context.ts) 中的依赖映射工具。由服务令牌推断实现类型，由 `deps` 和 `optDeps` 推断上下文，回调参数不参与反向推断。

```ts
export type PluginRegister = (r: Registrar) => void;

type UnitContext<D, O> = BootContext<
  ResolvedDeps<NoInfer<D>>,
  ResolvedOptDeps<NoInfer<O>>
>;

export interface Registrar {
  readonly id: string;

  service<T, D extends ServiceDeps<D> = EmptyDeps, O extends ServiceDeps<O> = EmptyDeps>(
    token: ServiceDefinition<T>,
    spec: {
      readonly deps?: D;
      readonly optDeps?: O;
      readonly create: (ctx: UnitContext<D, O>) => NoInfer<T> | Promise<NoInfer<T>>;
    },
  ): void;

  task<D extends ServiceDeps<D> = EmptyDeps, O extends ServiceDeps<O> = EmptyDeps>(
    name: string,
    spec: {
      readonly deps?: D;
      readonly optDeps?: O;
      readonly execute: (ctx: UnitContext<D, O>) => void | Promise<void>;
    },
  ): void;

  ext(hook: (ctx: MountContext) => void): void;
}
```

`PluginRegister` 描述 `plugin.ts` 的默认导出。插件如需知道自己的身份，可读取 Host 注入的只读 `r.id`。执行时的 `ctx.id` 也取自同一次输入快照。

`register` 可以把同一个 `r` 同步传给多个辅助函数。`Registrar` 只接收声明，没有服务查询和生命周期方法。将可变状态放在 `register` 内即可按次隔离。模块顶层和注册期间自行产生的外部副作用无法回滚。

| 上下文 | 有效期 | 可用能力 |
| --- | --- | --- |
| `Registrar` | 一次同步 `register` | `id`、`service`、`task`、`ext` |
| `BootContext` | 一个 `create` 或 `execute` 结束前 | `id`、`deps`、`optDeps`，登记启停和同步或异步清理 |
| `MountContext` | 一个同步 `ext` 回调返回前 | `id`、`use`、`tryUse`，登记同步清理 |

两类执行上下文都满足 `DisposeScope`。三个上下文对象均冻结。撤销后调用其方法抛 `CONTEXT_REVOKED`。

### 2.2 Layer 1 接收宿主输入，按挂载实例卸载

```ts
export interface PluginInput {
  readonly id: string;
  readonly register: PluginRegister;
}

declare const mountBrand: unique symbol;

export interface MountHandle {
  readonly pluginId: string;
  readonly [mountBrand]: true;
}

export interface Host {
  boot(plugins: readonly PluginInput[]): Promise<readonly MountHandle[]>;
  start(options?: HostStartOptions): Promise<void>;
  shutdown(options?: HostShutdownOptions): Promise<void>;

  mount(plugin: PluginInput): MountHandle;
  mountAll(plugins: readonly PluginInput[]): readonly MountHandle[];
  unmount(handle: MountHandle): boolean;

  use<T>(token: ServiceDefinition<T>): T;
  tryUse<T>(token: ServiceDefinition<T>): T | undefined;
  phase(): HostPhase;
  inspect(): HostSnapshot;
}
```

| 本次收集结果 | `boot` | `mount` / `mountAll` |
| --- | --- | --- |
| 至少一个 `ext`，没有启动单元 | 初始挂载，返回句柄 | 允许，返回句柄 |
| 含任意 `service` 或 `task`，可同时含 `ext` | 常驻，随 Host 清理，无句柄 | `PLUGIN_REQUIRES_BOOT` |
| 空声明 | `INVALID_ARGUMENT` | `INVALID_ARGUMENT` |

`boot` 和 `mountAll` 成功后按输入顺序返回冻结的句柄数组，`boot` 跳过常驻插件。空列表合法。调用方通过 `handle.pluginId` 匹配插件，需要独立卸载时保存句柄。`inspect()` 仅提供状态，不能从快照恢复句柄。丢弃句柄后，Host 仍会在停机时清理挂载。

**插件 ID 标识活跃插件，句柄标识某个 Host 内的一次挂载。** 句柄是冻结的轻量对象。`mountBrand` 仅用于类型约束，运行时按句柄对象引用查找。卸载不执行 `register`，也不读取外部对象的属性。命中时先摘除记录再清理，成功返回 `true`。在允许卸载的阶段，旧句柄、其他 Host 的句柄或同 ID 的仿造对象均返回 `false`，非对象参数报 `INVALID_ARGUMENT`。

同一份 `PluginInput` 可以在多个 Host 使用，也可以卸载后重新挂载。重挂重新运行 `register` 并验证结果。只有成功提交才会交付新句柄。Host 无需为卸载长期保存输入对象。

## 3. 收集、执行和提交

### 3.1 一次操作只注册一次

1. 在访问外部数组和属性前建立[阶段与重入保护](../../packages/zero/src/layer1/phase.ts)。复制列表，按 `PluginInput` 对象引用查重，单次读取每项的 `id` 和 `register`。ID 必须是无首尾空白的非空字符串，入口必须是函数，否则报 `INVALID_ARGUMENT`。批内或与活跃插件重复的输入引用和 ID 均报 `DUPLICATE_PLUGIN`，记录 `pluginId`、`operation` 和 `sameReference`。整批身份合法后才调用第一个 `register`。
2. 按输入顺序逐个创建 Registrar，普通函数调用 `register`。保留 `service` 和 `task` 的交错声明顺序，按插件收集 `ext` 回调。声明时检查服务引用、服务 ID 和插件内任务名，重复分别报 `DUPLICATE_SERVICE` 或 `DUPLICATE_TASK`。收集失败立即停止，丢弃临时数据。
3. `boot` 将启动单元交给[规划器](../../packages/zero/src/layer1/planner.ts)。必填依赖和已解析的可选依赖构成有效边，按服务令牌引用匹配。缺失必填依赖或出现环时，不运行任何工厂、任务或挂载回调。
4. `mount` 和 `mountAll` 共用执行路径。整批收集成功后检查有无启动单元。若有，抛 `PLUGIN_REQUIRES_BOOT`，携带首个不符合条件的 `pluginId` 和 `operation`。即使它排在最后，也没有任何 `ext` 开始执行。

### 3.2 两种执行顺序

```text
created → booting
          收集并规划 → 按拓扑序串行执行 create / execute → 冻结服务绑定
          → 按插件输入顺序、插件内声明顺序执行 ext
          → 提交 → booted → starting → running
                             onStart 按正拓扑、单元内 FIFO 执行

running → shutting_down
          ① 已进入单元的 onStop，逆拓扑
          ② 挂载作用域的 onDispose，逆挂载序
          ③ 启动单元的 onDispose，逆拓扑
          → stopped
```

三段清理各自在单元或作用域内按 LIFO 执行。同一插件内的单元也需要显式依赖才能保证先后关系。`ext` 可以读取所有已绑定的服务，调用顺序完全独立于启动单元的拓扑序。

例如两个入口任务都依赖一个共享服务。逆拓扑保证两个任务都先停止接收，随后共享服务在自己的 `onStop` 中排空一次。若排空期间仍需某个客户端，应将其释放放在 `onDispose`，或通过依赖边保证客户端晚于消费方停止。入口同时依赖两个服务，无法决定这两个服务之间的顺序。

沿用[七态 Host](../plan/zero-host-lifecycle/PLAN.md)。`booting` 时请求停机报 `INVALID_PHASE`。`booted` 时允许跳过启动直接停机。进入启动单元时先记录其停止钩子，再执行启动钩子，覆盖半启动失败和只登记 `onStop` 的单元。启动取消时通过 `AbortSignal` 通知当前钩子，等待其结束再清理。并发停机共享进行中的 Promise。

### 3.3 一个挂载作用域，一条清理栈

每个有 `ext` 的插件在一次挂载中只有一条同步清理栈。每个回调获得独立的 `MountContext`。第一个回调保存的上下文在第二个回调中已失效。若第一个回调登记 A、B，第二个登记 C 后抛错，则跳过后续回调，按 C、B、A 清理。

`register` 和每个 `ext` 均按普通函数调用。**先撤销上下文，再检查返回值**，因为读取返回值的 `.then` 也可能执行用户代码。

```ts
let result: unknown;
try {
  result = callback(scope.ctx);
} finally {
  scope.revoke();
}
assertNotThenable(result, label, meta);
```

`register`、`ext` 和挂载清理钩子返回 thenable 均按 `ASYNC_NOT_SUPPORTED` 处理，清理时记为一次清理失败。`create` / `execute` 支持异步，结束时撤销 `BootContext`。

### 3.4 批次的可见性

**Host 在整批挂载成功后一次提交插件记录。** 初始挂载期间 `phase()` 为 `booting`，`ctx.use()` 可用，`host.use()` 不可用。`inspect()` 的插件和服务列表在提交前保持为空。运行期 `mountAll` 执行期间，`inspect()` 保持批次开始前的插件列表。失败回滚不发布临时记录或句柄。

服务实例内部的写入立即可见。例如 A 写入注册表后，B 的回调就能读到它。若 B 抛错，Host 会依次执行 B 和 A 登记的清理钩子，无法收回已发出的请求或已交给其他代码的函数引用。

- 仅在 `booted` 和 `running` 允许同步挂载或卸载。重入保护覆盖输入读取、收集、执行和清理。观察者只能调用 `phase()` 和 `inspect()`。
- 卸载影响后续查找。新请求应读取当前注册表或使用 [`createDerived`](../../packages/zero/src/layer2/derived/derived.ts) 按版本重算。Pipeline 和 EventBus 已捕获的在途快照继续运行。
- 重挂追加到末尾。管道 A → B 若在 B 短路，重挂 A 后顺序变成 B → A，A 可能不再收到调用。必须先于所有热插拔节点执行的检查可以用 `task` 注册。

## 4. 失败与诊断

### 4.1 每份清理只执行一次

| 场景 | 清理范围和顺序 | 结束阶段 |
| --- | --- | --- |
| `boot` 身份、收集或规划失败 | 丢弃临时数据，无执行期钩子 | `stopped` |
| 启动单元执行或绑定失败 | 从失败单元开始逆序释放已登记的清理 | `stopped` |
| 初始挂载失败 | 当前作用域 → 之前成功的作用域 → 启动单元，跳过 `onStop` | `stopped` |
| 运行期收集或准入失败 | 无挂载回调，无挂载清理 | 保持原阶段 |
| 运行期挂载失败 | 当前作用域 → 本批之前成功的作用域 | 保持原阶段 |
| 单独卸载清理失败 | 句柄已失效，继续尝试该作用域剩余清理 | 保持原阶段 |
| 从 `booted` 直接停机 | 挂载作用域 → 启动单元，跳过 `onStop` | `stopped` |
| 启动失败、取消或运行后停机 | 已进入单元的 `onStop` → 挂载作用域 → 启动单元 | `stopped` |

Host 决定清理范围和顺序，两个 Runtime 执行各自的清理钩子并返回失败记录。Host 在最外层操作统一调用一次 [`wrapRollbackError`](../../packages/zero/src/layer1/errors.ts)。清理成功时原样抛出主异常，清理失败时用 `ROLLBACK_FAILED` 保留原始 `cause` 和全部 `details.failures`。正常卸载或停机只发生清理错误时用 `DISPOSE_FAILED`。启动被并发停机打断时，`start()` 报 `START_ABORTED`，停机调用方接收清理失败。

即使清理失败，已摘除插件的 ID 也会释放，停机时不再重试同一批钩子。Zero 报告失败归属，不自动重挂。调用方应先处理可能残留的副作用。

### 4.2 按执行阶段命名

插件没有类别字段。启动单元的 `kind` 取 `"service"` 或 `"task"`，分别携带 `serviceId` 或 `taskName`。所有事件和错误明细统一使用这些名称。

| 事件 | 可观察信息 |
| --- | --- |
| `plugin:register:error` | 注册失败时携带 `operation`、`pluginId`、原始 `error` |
| `boot:plan` | `pluginIds` 按输入顺序列出全部插件，`units` 只包含启动图的单元 |
| `boot:unit:start/end` | 单元装配的开始与结果 |
| `start:unit:start/end`、`stop:unit:start/end`、`dispose:unit:start/end` | 单元启用、排空和释放的开始与结果 |
| `mount:start/end`、`unmount:start/end` | 每个作用域一对事件，含混合插件。挂载失败时报告从零开始的 `extIndex` |
| `boot:rollback:start/end` | 执行开始后发生失败时包围全部回滚，覆盖零启动单元的初始挂载失败 |
| `boot:end` | 成功提交或失败收尾后发一次。单个 `mount:end` 成功只表示该作用域执行完成 |

清理失败的 `stage` 取 `"stop"`、`"unmount"` 或 `"dispose"`，`hookIndex` 按相应清理栈的登记顺序计数。挂载栈跨多个 `ext` 连续计数。回滚和停机事件用 `mountCount` 统计待清理的挂载作用域，包含已进入的失败项。

`inspect()` 返回深冻结、可 JSON 序列化的 `{ phase, plugins, services }`。每个插件只出现一次。第 1 节启动成功后的 `plugins` 如下。

```json
[
  { "pluginId": "core", "removable": false, "mounted": true, "disposeHookCount": 1 },
  { "pluginId": "counter", "removable": true, "mounted": true, "disposeHookCount": 1 }
]
```

`removable` 表示本次注册可独立卸载，`mounted` 表示持有挂载作用域，`disposeHookCount` 只统计该作用域。通过 `task` 注册的 `help` 归任务单元，所以没有增加 `core` 的挂载清理计数。停机时混合插件撤下扩展后保留常驻身份，直到启动单元释放完成。

## 5. Zero 的 Runtime 如何重构

**保留两个内部 Runtime，按执行工作分工。** 服务与任务要等待异步装配、按依赖图启动和排空。扩展要支持同步挂载、即时回滚和单独摘除。两者共用一次收集结果，同一个插件在 Host 的 `PluginRegistry` 中只占一条记录。

当前 [`StaticRuntime.boot()`](https://github.com/escyezi/uniz/blob/0ca17edc2fea49fd32ebb0d4f52801fa596b2f9b9e8b2dda778e35488dcfdcb4/packages/zero/src/layer1/static_runtime.ts) 自行收集声明、规划、执行并保留插件 ID。[`DynamicRuntime` 内部的 `mountBatch`](https://github.com/escyezi/uniz/blob/0ca17edc2fea49fd32ebb0d4f52801fa596b2f9b9e8b2dda778e35488dcfdcb4/packages/zero/src/layer1/dynamic_runtime.ts) 会拒绝这些 ID，且每个插件挂载成功后立即写入 `mounted`。把第 1 节的 `core` 分别交给现有两个 Runtime，它在挂载自己的 `hello` 时就会遇到 ID 冲突。运行期批次也会提前暴露部分结果。

### 5.1 Host 只收集一次

[`host.ts`](../../packages/zero/src/layer1/host.ts) 负责七态生命周期、重入保护、批次执行顺序和错误归并。`boot`、`mount` 和 `mountAll` 共用 Layer 1 内部的 `collectPlugins` 函数。它先对输入取快照，借助 `PluginRegistry` 校验整批身份，再逐个调用 `register`。两个 Runtime 都不接收 `PluginInput`，也不调用 `register`。

```text
Host.boot([core, counter])
  collectPlugins              调用 core.register 和 counter.register 各一次
  planner                     只规划 commands、greeting 和 help 三个单元
  await UnitRuntime.execute   装配服务，注册 help
  ServiceRegistry.freeze()    允许挂载回调同步查询服务
  MountRuntime.mount          执行 core 的扩展，注册 hello
  MountRuntime.mount          执行 counter 的扩展，注册 ping
  PluginRegistry.commit       一次发布两条插件记录，只为 counter 建立句柄索引
  Host                        进入 booted，返回含 counter 句柄的数组
```

运行期 `mount` / `mountAll` 在收集后拒绝含启动单元的批次，通过准入检查的批次复用同步挂载和提交逻辑。初始挂载在 `booting` 内执行，不递归调用公共 `host.mountAll()`。

### 5.2 StaticRuntime 改为 UnitRuntime

将 [`static_runtime.ts`](https://github.com/escyezi/uniz/blob/0ca17edc2fea49fd32ebb0d4f52801fa596b2f9b9e8b2dda778e35488dcfdcb4/packages/zero/src/layer1/static_runtime.ts) 重构为 `unit_runtime.ts`。每个 Host 持有一个实例，内部只保存单元身份和待执行的生命周期钩子。移出插件校验、`collectStaticUnits`、规划和插件 ID 集合，删除 `hasPluginId()`、`pluginIds()`。Host 将收集到的单元交给 [`planner.ts`](../../packages/zero/src/layer1/planner.ts)，把排序结果传给 Runtime。

| 内部操作 | 责任 |
| --- | --- |
| `execute(plan)` | 串行解析依赖快照，执行 `create` / `execute` 并绑定服务。每个单元在 `finally` 中撤销上下文并保存已经登记的清理，覆盖工厂抛错和绑定失败 |
| `start(context)` | 按拓扑序启动，进入单元时先记录停止钩子。沿用启动取消信号与错误归因，结束时释放启动钩子 |
| `stop(signal, reason)` | 只排空已进入的单元，按逆拓扑和单元内 LIFO 执行，返回全部停止失败 |
| `dispose(reason)` | 逆序释放已登记的单元清理，清空剩余钩子并返回失败记录。部分装配失败、未启动、已停止时均可调用 |

`execute` 失败时保留已登记的清理并原样抛出异常。现有 `dispose()` 会拒绝处于内部 `booting` 状态的调用，因此 `execute` 在异常退出前也要结束装配状态，允许 Host 随即调用 `dispose("rollback")`。Host 负责[服务表](../../packages/zero/src/layer1/registry.ts)的 `freeze()` 和最终 `clear()`，包括零启动单元的情况。UnitRuntime 只需要读取依赖快照和写入绑定的权限。

### 5.3 DynamicRuntime 改为 MountRuntime

从 [`dynamic_runtime.ts`](https://github.com/escyezi/uniz/blob/0ca17edc2fea49fd32ebb0d4f52801fa596b2f9b9e8b2dda778e35488dcfdcb4/packages/zero/src/layer1/dynamic_runtime.ts) 提取挂载和清理逻辑，放入 `mount_runtime.ts`。**`MountRuntime` 只有两个同步操作，分别执行一个插件的 `ext` 回调和一次挂载的清理函数。** 它用只读服务表提供 `ctx.use` 和 `ctx.tryUse`，向观察者报告执行结果。两个操作可以直接实现为模块函数，调用之间无需保存插件或清理栈。

原来的 `mounted`、`mountedIds` 和 `isReservedPluginId` 由第 5.4 节的统一插件表取代。批次循环由 Host 执行，运行期由 `phase.runSyncMutation` 保护整个操作，移除内部的 `runExclusive`。

**`MountRecord` 是 Zero 内部保存清理函数的记录。`MountHandle` 是调用方传给 `host.unmount` 的句柄。** 例如 `core` 的 `hello` 需要随 Host 撤下，所以有记录。由于 `core` 同时声明了服务和任务，它没有独立卸载句柄。

```ts
interface MountRecord {
  readonly pluginId: string;
  readonly hooks: readonly (() => void)[];
}

type MountResult =
  | { readonly ok: true; readonly record: MountRecord }
  | {
      readonly ok: false;
      readonly record: MountRecord;
      readonly extIndex: number;
      readonly error: unknown;
    };
```

- `mount(pluginId, callbacks)` 按声明顺序执行 `ext`。每个回调获得独立的短期上下文，所有 `ctx.onDispose` 写入同一条清理栈。首次失败就跳过后续回调，带回下标和原始异常。成功和失败都返回 `record`，即使其中没有钩子。用 `ok` 判断成败，保留 `throw undefined` 的语义。
- `unmount(record, reason)` 逆序执行这条记录中的所有清理函数，按发生顺序返回失败列表。单独卸载、回滚和停机都走这条路径。Host 负责选出要清理的记录。

### 5.4 PluginRegistry 保存已提交的插件

每个 Host 持有一个 Layer 1 内部的 `PluginRegistry`，实现在 `plugin_registry.ts` 中。已有的 [`ServiceRegistry`](../../packages/zero/src/layer1/registry.ts) 按服务令牌查找服务实例。`PluginRegistry` 按插件 ID 保存活跃记录，按句柄对象引用查找可单独卸载的挂载。它只读写记录，所有扩展回调和挂载清理都由 `MountRuntime` 执行。

| 时机 | `PluginRegistry` 的操作 |
| --- | --- |
| 收集前 | 按第 3.1 节检查输入引用和 ID，覆盖批内重复和已提交插件。检查期间不写入活跃表 |
| 整批成功 | `commit` 按输入顺序写入每个插件的身份及可选的 `MountRecord`，仅为纯扩展插件创建并索引句柄 |
| `host.inspect()` | 从已提交记录生成第 4.2 节的 `plugins` 快照，隐藏句柄与清理函数 |
| `host.unmount(handle)` | 按句柄引用查找，命中时先删除插件记录及句柄索引，再把 `MountRecord` 交给 Host。未命中时 Host 返回 `false` |
| 停机 | 按逆挂载序逐个摘除并交出挂载记录。纯扩展插件同时移除，含启动单元的插件保留身份，直到单元释放完成 |

输入引用查重可用 `WeakMap` 将 `PluginInput` 关联到本次注册的轻量身份对象，只有它与当前 ID 对应的身份相同时才算活跃。身份对象不捕获输入、服务、作用域或清理钩子。

### 5.5 提交与回滚由 Host 统一编排

Host 暂存本批的挂载记录。每次 `MountRuntime.mount` 返回后，先保存 `record` 再检查 `ok`，这样失败回调已登记的清理也在回滚范围内。整批成功后，Host 同步调用一次 `PluginRegistry.commit`，将记录交给插件表。提交过程中不调用用户代码，提交后才通知观察者阶段变化。

| 路径 | 调用顺序 |
| --- | --- |
| 单元执行或绑定失败 | `UnitRuntime.dispose` → `ServiceRegistry.clear` |
| 初始挂载失败 | 失败项和本批成功项逆序调用 `MountRuntime.unmount` → `UnitRuntime.dispose` → `ServiceRegistry.clear` |
| 运行期挂载失败 | 只对本批临时记录逆序调用 `MountRuntime.unmount`，不触及已提交插件和服务表 |
| 单独卸载 | `PluginRegistry` 按句柄摘除挂载 → `MountRuntime.unmount` |
| 从 `booted` 直接停机 | 逆序摘除挂载并调用 `MountRuntime.unmount` → `UnitRuntime.dispose` → 清空两张表 |
| 启动失败或运行后停机 | `UnitRuntime.stop` → 逆序摘除挂载并调用 `MountRuntime.unmount` → `UnitRuntime.dispose` → 清空两张表 |

若在 `starting` 期间收到停机请求，Host 发出取消信号，等 `UnitRuntime.start()` 结束后再进入 `runTeardown`。`UnitRuntime.stop()` 只读取已进入的单元记录，Host 无需再检查 `staticRuntime.phase() === "running"`。结束 Host 生命周期时，在最外层 `finally` 清空服务表及活跃索引。

例如初始挂载时 `counter` 注册 `ping` 后抛错，`MountRuntime.mount` 返回含有 `ping` 清理函数的失败记录。此时两条记录都在 Host 的临时列表中，`PluginRegistry` 仍为空。Host 依次把 `counter` 和 `core` 的记录交给 `MountRuntime.unmount`，撤下 `ping` 和 `hello`，最后由 `UnitRuntime.dispose` 释放 `help` 任务和服务。即使撤下 `ping` 时有清理抛错，后两步仍要执行。Host 在所有清理结束后按第 4 节归并错误，发出一次 `boot:end`。

### 5.6 配套改动与引用回收

| 位置 | 职责 |
| --- | --- |
| [Layer 0](../../packages/zero/src/layer0/) | 导出 `PluginRegister` 和 `Registrar` 类型，唯一运行时导出为 `defineService` |
| [scope.ts](../../packages/zero/src/layer1/scope.ts) 与 [validate.ts](../../packages/zero/src/layer1/validate.ts) | 支持共享收集器以及多个短期挂载上下文写入同一条清理栈 |
| [observer.ts](../../packages/zero/src/layer1/observer.ts) 与 [errors.ts](../../packages/zero/src/layer1/errors.ts) | Runtime 报告单元和作用域的执行结果。Host 报告批次、阶段和跨作用域的回滚结果 |
| [Layer 2](../../packages/zero/src/layer2/) | 注册表、Pipeline 和 EventBus 的 `attach(r)` 通过 `r.service` 声明服务。实例方法接受 `DisposeScope`，蓝图便捷方法接受 `MountContext` |

撤销上下文时切断它到收集器、服务表和钩子数组的内部引用。装配后释放声明、计划和已执行回调，启动后释放 `onStart`，卸载后释放对应挂载记录和清理栈。外部长期持有失效句柄也不应阻止 Host 和插件回收。

## 6. 验收

通过公开 Host、Layer 2 原语和事件序列验证以下行为。

| 场景 | 预期结果 |
| --- | --- |
| 第 1 节完整示例 | 初始装配时两个插件各注册一次，仅 `counter` 获得句柄。卸载后 `help` 立即反映变化，重挂时只重新注册 `counter`，计数从头开始 |
| 身份来源 | 仅改变输入 ID，保持入口函数和命令名 `ping` 不变。`r.id`、`ctx.id`、命令归属、句柄、快照及事件均使用新 ID。缺少 ID 时在注册前失败 |
| 声明和类型 | 推断必填及可选依赖，拒绝与令牌类型不符的返回值。Registrar 无清理权限，MountContext 无声明权限 |
| 身份、图和热挂载预检 | 重复身份时未调用 `register`。缺依赖或成环时未执行工厂。热挂载末项有启动单元时未执行任何 `ext` |
| 同一输入多次挂载 | 重挂获得新句柄。旧句柄、跨 Host 句柄、同 ID 仿造句柄均无法卸载当前实例 |
| 混合插件停机 | 撤下 `hello` 后，在 `core` 的 `unmount:end` 事件中调用 `inspect()`，仍能看到唯一的 `core` 记录且 `mounted` 为 `false`。停机完成后记录消失 |
| 多个 `ext` 和返回值访问器 | 跨回调使用旧上下文失败，读取 `.then` 时上下文已撤销。第二个回调失败时按 C、B、A 清理 |
| 批次可见性 | B 能读到 A 的注册表条目，`inspect()` 无本批记录。B 失败后不交付任何句柄，之前已提交的插件不受影响。回滚完成后可用相同 ID 重试 |
| 单元装配失败 | 工厂登记清理后抛错，或返回非法服务值导致绑定失败。当前单元和此前单元的清理各执行一次，未执行任何 `ext` |
| 初始挂载失败 | 不进入 `booted`，无 `onStop`。挂载和单元清理同时失败时只包装一次，全部失败按发生顺序归并 |
| 仅有扩展的初始挂载失败 | 首个插件在登记清理后 `throw undefined`。仍执行一次清理，发出一对 `boot:rollback:start/end`，清理成功时保留原始拒绝值 |
| 共享服务和两个入口任务 | 交换输入顺序后仍先停所有已进入的入口，再排空一次。排空期间可查到扩展。跳过启动时不排空 |
| 释放与回收 | 清理失败后句柄失效，后续停机不重复清理。保留失效句柄、撤销上下文或仅持有 Host 时，检查不再需要的引用可回收 |

重写 [`static_runtime_test.ts`](https://github.com/escyezi/uniz/blob/0ca17edc2fea49fd32ebb0d4f52801fa596b2f9b9e8b2dda778e35488dcfdcb4/packages/zero/test/layer1/static_runtime_test.ts) 和 [`dynamic_runtime_test.ts`](https://github.com/escyezi/uniz/blob/0ca17edc2fea49fd32ebb0d4f52801fa596b2f9b9e8b2dda778e35488dcfdcb4/packages/zero/test/layer1/dynamic_runtime_test.ts)，分别验证部分装配后的释放和失败挂载记录的交还。将身份冲突、重入和批次回滚放在 Host 层验证。[`host_dynamic_test.ts`](https://github.com/escyezi/uniz/blob/0ca17edc2fea49fd32ebb0d4f52801fa596b2f9b9e8b2dda778e35488dcfdcb4/packages/zero/test/layer1/host_dynamic_test.ts) 中 B 能从 `mountedPlugins()` 看到 A 的旧断言改为上表的批次可见性检查。通过 [`observer_test.ts`](../../packages/zero/test/layer1/observer_test.ts) 验证两个 Runtime 的清理都在同一对回滚事件内完成。

更新[导出与分层检查](../../packages/zero/test/boundary/zero_dependencies_test.ts)和[验证套件](../../packages/zero/test/verification/)，覆盖七态操作、观察者重入、启动取消、异步交错、GC 及跨运行时行为。实现完成后在 `uniz/` 运行 `bun run lint` 和 `bun run test`。
