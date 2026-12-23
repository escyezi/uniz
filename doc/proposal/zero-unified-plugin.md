# Zero 统一插件模型重构提案

历史讨论稿，以 `uniz` 的 `0ca17ed` 为基线。本文保留当时拟议的接口和错误码。最终设计见[迁移记录](../plan/zero-unified-plugin/REPORT.md)，当前用法见 [Zero Host](../../packages/zero/src/layer1/README.md)。

## 1. 建议与动机

建议将插件统一为 **一个身份、一个同步的 `register(r)` 入口**。插件通过 `r.service()`、`r.task()`、`r.ext()` 声明服务、任务和扩展。`ext` 是 extension 的缩写，回调在挂载阶段执行。Zero 根据实际声明决定执行阶段和能否整体热卸载。Half 负责从 `manifest.json` 读取身份、筛选插件并加载入口。

以 QQBot 为例，它需要提供一个长期运行的平台客户端，还要向工具注册表贡献撤回消息的工具。现有模型有两种写法。

- 在一个静态插件中用 `boot.run` 注册工具。工具在静态装配期间就写入注册表，清理晚至静态销毁阶段。
- 拆出一个动态插件，在所有服务就绪后挂载工具。两个插件需要不同的 ID，应用还要协调它们的启用、诊断和失败清理。

如果工具与客户端始终一起启停，维护两个插件身份没有业务收益。统一后，QQBot 可以在服务表冻结后挂载工具，停机时先排空请求、再移除工具、最后释放客户端。希望独立卸载的工具仍可单独成插件。

| 需要决定的问题 | 本提案的建议 |
| --- | --- |
| 插件作者是否选择 static / dynamic | 取消公开的 `kind` 和两种定义函数，由 Host 收集声明 |
| 启动时谁负责初始挂载 | `host.boot(plugins)` 收集整批声明、装配服务并完成初始挂载，成功后进入 `booted` |
| 混合插件能否单独停用工具 | 首版按整个插件管理，含 `service` 或 `task` 的插件随 Host 释放 |
| 运行中能否添加 Service | 保留冻结的服务绑定表，运行时只接受纯挂载声明 |
| 插件清单放在哪里 | 由 Half 处理。直接使用 Zero 时传入普通的 `{ id, register }` 对象即可 |

继续保留 Zero 的零运行时依赖、层间边界、基于对象引用的 Service 寻址、七态 Host 和三段停机。此次不引入动态服务替换、级联重启、模块缓存失效、配置热更新或插件安装器。

## 2. 从插件作者的视角看

### 2.1 一份可组合的注册函数

下面的例子使用现有 Layer 2 键值注册表。为突出生命周期，用问候服务和两个命令代替平台连接。

```ts
// shared/commands.ts
import { defineKeyedRegistry } from "@escyezi/zero";

export const commands = defineKeyedRegistry<string, () => string>(
  "example:commands",
);
```

```ts
// plugins/core/plugin.ts
import type { Registrar } from "@escyezi/zero";
import { commands } from "../../shared/commands.ts";

export default function register(r: Registrar) {
  commands.attach(r);
}
```

```ts
// plugins/greeting/plugin.ts
import { defineService, type Registrar } from "@escyezi/zero";
import { commands } from "../../shared/commands.ts";

const greeting = defineService<() => string>("greeting:_say");

export default function register(r: Registrar) {
  r.service(greeting, {
    create: () => () => "你好",
  });

  r.ext((ctx) => {
    const say = ctx.use(greeting);
    commands.register(ctx, "hello", say);
  });
}
```

```ts
// plugins/ping/plugin.ts
import type { Registrar } from "@escyezi/zero";
import { commands } from "../../shared/commands.ts";

export default function register(r: Registrar) {
  r.ext((ctx) => {
    commands.register(ctx, "ping", () => "pong");
  });
}
```

`core` 通过 `attach(r)` 间接声明了 Service。`greeting` 同时提供 Service 和命令。`ping` 只注册命令，能够独立卸载。三个入口的形态完全一致。大型插件可以将同一个 `r` 同步传给 `registerServices(r)`、`registerTools(r)` 等普通函数。

### 2.2 直接使用 Zero

```ts
// main.ts
import { createHost } from "@escyezi/zero";
import { commands } from "./shared/commands.ts";
import core from "./plugins/core/plugin.ts";
import greeting from "./plugins/greeting/plugin.ts";
import registerPing from "./plugins/ping/plugin.ts";

const ping = { id: "ping", register: registerPing };
const host = createHost();

await host.boot([
  { id: "core", register: core },
  { id: "greeting", register: greeting },
  ping,
]);

try {
  await host.start();
  const registry = host.use(commands.service);
  registry.get("hello")?.(); // "你好"
  registry.get("ping")?.();  // "pong"

  host.unmount(ping);        // true，hello 仍然可用
  registry.has("ping");      // false
  host.mount(ping);          // 重新执行 register，获得新的作用域
} finally {
  await host.shutdown();
}
```

同一份插件定义可以交给多个 Host。每次实际注册都会重新运行 `register`，因此在函数体内创建的普通内存状态可以按次隔离。模块顶层的可变对象仍然会被共享。只把不可变契约、Service 令牌和无状态辅助函数放在模块顶层。

### 2.3 启动任务与资源归属

`r.task` 保留具名任务和显式依赖。在 `create` 或 `execute` 内登记异步生命周期，例如平台入站任务可以依赖平台客户端和 Agent。

```ts
r.task("ingress", {
  deps: { client: clientService, agent: agentService },
  execute(ctx) {
    const { client, agent } = ctx.deps;
    ctx.onStart((signal) => client.startIngress(agent, signal));
    ctx.onStop(() => client.stopIngress());
  },
});
```

这里假设 `stopIngress()` 只关闭新入口。客户端所属的 `service` 单元负责释放它，Agent 单元负责排空房间。若排空时仍需要客户端，必须通过服务依赖图表达这个关系。放在同一插件中不会自动建立依赖边。启动任务也允许只登记 `onStop`，保留原有的排空语义。

## 3. 公共契约

### 3.1 Layer 0

以下为类型草图。`service` 和 `task` 用现有接口的索引类型简写，实施时将 [context.ts](../../packages/zero/src/layer0/context.ts) 中的完整泛型方法签名直接移到 `Registrar`，删除旧名称。

```ts
export interface PluginDefinition {
  readonly id: string;
  readonly register: PluginRegister;
}

export type PluginRegister = (r: Registrar) => void;
export type MountHook = (ctx: MountContext) => void;

export interface Registrar {
  readonly id: string;
  readonly service: BootRegisterContext["provide"];
  readonly task: BootRegisterContext["run"];
  ext(hook: MountHook): void;
}
```

| 上下文 | 生效范围 | 能做什么 | 结束时机 |
| --- | --- | --- | --- |
| `Registrar` | 一次 `register` | 声明 Service、具名任务和挂载回调 | 函数同步返回或抛错 |
| `BootContext` | 一个 `create` 或 `execute` | 读取 `deps` / `optDeps`，登记 `onStart`、`onStop` 和异步或同步的 `onDispose` | 当前工厂或任务结束 |
| `MountContext` | 一个插件的本次挂载 | 同步 `use` / `tryUse`，登记同步 `onDispose`，向 Layer 2 注册扩展 | 本插件所有挂载回调执行完或首次失败 |

`Registrar` 没有 `use`、`onDispose`、`onStart` 或 `onStop`，也不满足 `DisposeScope`。它只接收声明。把 IO、计时器、外部注册等推迟到有明确清理归属的执行阶段。框架无法回滚模块顶层或注册函数自行产生的外部副作用。

选择显式 `r` 的理由是让注册归属一目了然，保留同步控制流和闭包，同时避免依赖 ESM 首次求值时的全局注册状态。相比默认导出声明数组，`register` 还提供了自然的逐次状态隔离点。

### 3.2 Layer 1

```ts
// Host 中与本提案相关的操作
interface Host {
  boot(plugins: readonly PluginDefinition[]): Promise<void>;
  mount(plugin: PluginDefinition): void;
  mountAll(plugins: readonly PluginDefinition[]): void;
  unmount(plugin: PluginDefinition): boolean;
  removablePlugins(): readonly PluginDefinition[];
}
```

`start`、`shutdown`、`phase`、`use` 和 `tryUse` 保持原签名。建议将原 `mountedPlugins()` 改名为 `removablePlugins()`，只返回可由调用方卸载的定义引用，按挂载顺序生成冻结的数组快照。包含挂载回调的常驻插件也已挂载，完整状态通过 `inspect()` 查询。这样无需为查询而长期强引用常驻插件的定义和注册闭包。

| 本次成功收集的声明 | 可传给 `boot` | 可传给 `mount` / `mountAll` | 成功后可独立卸载 |
| --- | --- | --- | --- |
| 仅一个或多个 `ext` | 是 | 是 | 是 |
| 仅 `service`、`task` 或二者组合 | 是 | 否 | 否 |
| `service` 或 `task` 加任意 `ext` | 是 | 否 | 否 |
| 无声明 | 建议拒绝 | 建议拒绝 | 不适用 |

即便 `task` 只登记一个同步回调，它也进入了启动图，按常驻处理。空插件建议以 `INVALID_ARGUMENT` 拒绝，避免遗漏声明时静默占用 ID。空的插件列表仍合法。旧的占位插件可显式登记 `r.ext(() => {})`，或由调用方从列表中移除。

是否可卸载由**本次注册结果**决定。卸载后再次挂载会重新收集和检查，不能依据上次结果跳过校验。热挂载只保证作用域内的能力可撤回，无法替插件取消所有在途异步工作。需要异步排空的资源应归属启动单元。

## 4. 收集声明与执行分离

### 4.1 从现有实现中提取收集器

当前 [static_runtime.ts](https://github.com/escyezi/uniz/blob/0ca17edc2fea49fd32ebb0d4f52801fa596b2f9b9e8b2dda778e35488dcfdcb4/packages/zero/src/layer1/static_runtime.ts) 在 `boot` 内部完成静态插件验证、收集、规划和执行。[scope.ts](../../packages/zero/src/layer1/scope.ts) 的 `createBootCollector` 已实现了单次注册作用域、重复声明检查和撤销。[dynamic_runtime.ts](https://github.com/escyezi/uniz/blob/0ca17edc2fea49fd32ebb0d4f52801fa596b2f9b9e8b2dda778e35488dcfdcb4/packages/zero/src/layer1/dynamic_runtime.ts) 目前直接执行定义中的 `mount`。

建议把同步收集从静态执行路径中提取为 Layer 1 内部的 `collectPlugins`，在 `boot` 和运行期挂载时共用。收集器只接收已完成身份校验的插件，既不持有 Host，也不读取 Host 阶段。

```ts
// Layer 1 内部的短期数据，禁止作为公开 API 或长期缓存
interface CollectedPlugin {
  readonly ref: PluginDefinition;
  readonly id: string;
  readonly units: readonly BootUnit[];
  readonly mountHooks: readonly MountHook[];
}
```

`units` 保留 `service` 与 `task` 的原始交错顺序，合并时按插件输入顺序展开。不能先收集全部服务再追加任务，否则会改变独立单元的相对顺序。整批共享 Service 引用和 ID 的查重表，每个插件单独维护任务名集合。保留声明时立即检查冲突的行为。

### 4.2 一次收集的边界

1. Host 按当前操作检查阶段和重入，在读取外部数组或属性前建立保护。复制输入列表，快照每个定义的 `id` 与 `register`，检查形状、引用和 ID 冲突。整批身份检查完成前不调用任何注册函数。
2. 按输入顺序为每个插件创建独立、冻结、可撤销的 Registrar。以普通函数调用保存的 `register`。同一批次内每个插件最多调用一次，前序失败时跳过剩余插件。
3. `service` / `task` 沿用现有令牌、spec、依赖记录的校验及单次读取规则。`ext` 验证函数后按调用顺序追加，允许多个回调。此时不调用任何工厂、启动任务或挂载回调。
4. `register` 返回 thenable 时按 `ASYNC_NOT_SUPPORTED` 失败。无论成功、抛错或违反同步约束，都在 `finally` 中撤销 Registrar 并切断它到收集状态的引用。迟到的声明抛 `CONTEXT_REVOKED`。
5. 收集成功后由调用方决定如何使用结果。收集失败则丢弃临时数据。Host 不提供额外的“试注册”接口，Half 也不提前运行一次注册函数探测能力。

TypeScript 中 `void` 回调仍可能返回 Promise。保留 [validate.ts](../../packages/zero/src/layer1/validate.ts) 对 thenable 的运行时检测和拒绝处理。相同规则用于每一个 `ext` 和挂载作用域的清理回调。

## 5. Host 生命周期

### 5.1 初始装配由一次 boot 提交

```text
created
  └─ boot(plugins) → booting
       ① 收集所有插件的声明
       ② 规划静态单元，按拓扑序执行 create / execute
       ③ 冻结 Service 绑定表
       ④ 按插件输入顺序执行初始扩展回调
       ⑤ 提交整个结果 → booted
                          └─ start() → starting → running
```

- **先规划后执行**。沿用 [planner.ts](../../packages/zero/src/layer1/planner.ts) 的拓扑算法。必填依赖和已解析的可选依赖构成有效边，缺少必填依赖或存在环时，任何工厂都不能开始执行。
- **两种顺序各自确定**。静态单元按依赖图执行。挂载按插件输入顺序、单插件内按 `ext` 的声明顺序执行。即使 `r.ext` 写在 `r.service` 前面，也能读取后者提供的 Service。挂载顺序会影响管道和监听器顺序，Half 应提供稳定的输入列表。
- **所有挂载完成后才开入口**。`create` 可以拿到注册表对象，但不应在此时缓存完整工具清单。启动时需要读取全部贡献的服务应在 `onStart` 或运行期读取。
- **提交前隐藏中间状态**。初始挂载使用私有的、已冻结的 registry 创建 MountContext。此时 `host.phase()` 仍为 `booting`，`ctx.use()` 可用，`host.use()` 不可用。初始挂载不能递归调用公共 `host.mountAll()`。成功前 `inspect()` 的插件和服务列表、`removablePlugins()` 均为空。失败清理完成后直接进入 `stopped`。
- **一个声明只执行一次**。初始挂载直接接收收集好的回调，不能重新调用 `register`。成功返回后调用方也无需再挂载同一批插件。

选择合并初始挂载，是因为统一入口下 Half 在执行注册前无法把输入分成两份。若仍由 Half 先行分类，就需要执行两次注册，或者将 Zero 的中间结果暴露给加载器。

### 5.2 挂载作用域

一个有 `ext` 的插件在每次挂载时拥有一个新作用域。全部挂载回调共用本次的 `MountContext` 和一条同步清理栈。每个回调均以普通函数调用，单独检查返回值。首次失败后跳过剩余回调，在退出回调序列时撤销上下文，再逆序清理。

假设同一个插件有两个回调，第一个注册命令 A、B，第二个注册命令 C 后抛错。实际清理顺序为 C、B、A。若某次清理失败，框架继续尝试其余清理，并保留失败归属。没有登记清理钩子的纯挂载插件也占用身份，仍可卸载。

混合插件的 `ext` 与 `service` 共享 `pluginId`，分别持有挂载清理栈和静态单元清理栈。内部将“校验新插件身份”和“执行已收集挂载回调”拆开，后者只能由经过校验的整批结果进入，避免将同一个插件的第二阶段误判成 ID 冲突。对外的重复身份检查始终有效。

### 5.3 运行期挂载与卸载

`mount`、`mountAll`、`unmount` 保持同步，仅允许在 `booted` 和 `running` 执行。沿用 [phase.ts](../../packages/zero/src/layer1/phase.ts) 的阶段、观察者和重入保护，保护范围涵盖外部属性读取、同步注册、挂载及清理。

1. `mount(plugin)` 与 `mountAll([plugin])` 使用同一条收集和执行路径。整批检查身份、收集声明、确认没有启动单元之后，才能开始第一个挂载回调。
2. 批次里若有插件声明了 `service` 或 `task`，以拟新增的 `PLUGIN_REQUIRES_BOOT` 拒绝操作。合法的注册函数可能已经执行，但未执行任何工厂或挂载回调。已运行的插件不受影响。
3. 遇到第一个挂载错误时，先回滚当前插件，再逆序撤销本批次已经挂载的插件。保留批次开始前的插件，Host 阶段不变。Host 会移除本批次的挂载记录，扩展能否完全撤销取决于清理函数是否成功。回调可能同步观察到前面插件已写入的注册表，框架不承诺事务隔离或恢复任意业务副作用。
4. `unmount` 优先按原始定义对象引用查找，命中后无需重读属性或执行 `register`。先移除挂载记录，再执行清理。成功返回 `true`。合法但未命中的对象返回 `false`，包括 ID 相同的另一个对象及重复卸载。
5. 传入当前常驻插件的原始引用时，建议抛 `PLUGIN_REQUIRES_BOOT`，提示随 Host 重建。不能只摘掉混合插件的挂载部分。独立卸载成功后允许相同 ID 重新注册。

例如，已有 `core`，运行时提交 `mountAll([ping, greeting])`。因为 `greeting` 提供 Service，整批在挂载前失败，`ping` 从未出现在命令表中。如果改为两个纯挂载插件，第二个注册重名命令时失败，则第一个会实际挂载并被回滚。二者的可观察行为需要分别测试。

### 5.4 启动、取消和释放

沿用[现有 Host 生命周期设计](../plan/zero-host-lifecycle/PLAN.md)。不为收集或初始挂载增加 Host 阶段。

| 入口 | 行为 |
| --- | --- |
| `booted → start()` | 正拓扑、单元内 FIFO 执行 `onStart`。进入单元后先记录其停止钩子，覆盖部分启动和只有 `onStop` 的单元 |
| `booted → shutdown()` | 允许跳过 `start`，直接逆序释放挂载作用域及静态资源，不触发 `onStop` |
| `running → shutdown()` | 逆拓扑排空已进入单元，随后逆挂载顺序释放全部挂载作用域，最后逆拓扑释放静态资源。各单元内清理均为 LIFO |
| `starting` 期间取消或停机 | 沿用现有 AbortSignal 协作取消、等待当前钩子结束、错误归因与共享停机 Promise 的规则 |
| `booting` 期间请求停机 | 保持 `INVALID_PHASE`。Half 可记录退出请求，在 `boot` 成功后直接停机，跳过 `start` |
| `shutting_down` 或 `stopped` 重复停机 | 分别复用进行中的停机 Promise 或幂等完成 |

`onStop` 排空期间，纯挂载插件和混合插件的挂载能力都仍可用。业务处理器应持有装配时取得的服务引用，避免停机后重新通过 Host 查询服务。

## 6. 失败语义与诊断

### 6.1 回滚责任

| 失败点 | 需要清理的内容 | 最终阶段 |
| --- | --- | --- |
| 初始身份检查、收集、静态规划 | 丢弃临时数据，不运行任何生命周期钩子 | `stopped` |
| 静态单元执行或绑定 | 已进入单元登记的静态 `onDispose`，含失败单元 | `stopped` |
| 初始挂载 | 当前作用域 → 先前成功挂载的作用域 → 全部已装配静态资源。此时不调用 `onStop` | `stopped` |
| 运行期批量挂载 | 当前作用域 → 本批次先前成功的作用域 | 保留原阶段 |
| `start` 失败 | 已进入单元的 `onStop` → 全部挂载作用域 → 静态资源 | `stopped` |
| 单独卸载清理失败 | 尝试执行该插件的全部清理，保持已摘除状态 | 保留原阶段 |

**建议由 Host 统一完成初始装配的错误归并。** 当前静态和动态执行器各自在失败时调用 `wrapRollbackError`。若直接嵌套，初始挂载和静态释放同时失败时，调用方会收到两层 `ROLLBACK_FAILED`。

实施时让内部执行步骤返回原始异常和清理失败列表，或者让同一个操作持有清理失败列表。每个作用域只由一个执行器负责清理，最外层操作在所有清理结束后调用一次 [wrapRollbackError](../../packages/zero/src/layer1/errors.ts)。不能根据用户抛出的错误码猜测它是否已被框架包装。

- 清理全部成功，原样抛出主异常，保留对象身份。
- 有清理失败，抛 `ROLLBACK_FAILED`，`cause` 为原始异常，`details.failures` 按实际发生顺序保留全部记录。
- 正常卸载或停机只有清理失败时，沿用 `DISPOSE_FAILED`。
- 新增的 `PLUGIN_REQUIRES_BOOT` 至少携带 `pluginId` 和 `operation`。冲突仍为 `DUPLICATE_PLUGIN`，保留 `sameReference`，用操作名代替旧的插件 `kind`。上下文撤销错误把 `boot_register` 改为 `registrar`。

### 6.2 状态快照与事件

建议把 [HostSnapshot](../../packages/zero/src/layer1/observer.ts) 的 `staticPlugins` / `dynamicPlugins` 合并为一个 `plugins` 数组。每个 ID 只出现一次。`phase` 与 `services` 保留。示例取自第 2 节，展示运行期间的插件部分。

```json
[
  { "pluginId": "core", "removable": false, "mounted": false },
  { "pluginId": "greeting", "removable": false, "mounted": true },
  { "pluginId": "ping", "removable": true, "mounted": true }
]
```

`mounted` 表示当前持有挂载作用域。可以继续附带 `disposeHookCount` 表示该作用域的清理钩子数，避免与静态单元的清理钩子混淆。按初始输入顺序和后续成功挂载顺序列出，重挂追加到末尾。停机时混合插件的挂载作用域释放后，常驻身份保留到静态释放完成。所有快照仍为深冻结、可 JSON 序列化的纯数据。

保留 `boot:plan` 上的临时依赖描述，改为报告统一的插件 ID 列表和静态单元计划。建议首版沿用 `dynamic:mount:*`、`dynamic:unmount:*`、清理失败的 `stage: "dynamic"` 及 `dynamicCount`，统一解释为挂载作用域及其数量，包含混合插件。每个作用域发一对挂载事件，初始挂载按批次处理。`boot:end` 在初始挂载提交或全部回滚之后只发一次。观察者仍仅允许查询，不能重入修改 Host。

### 6.3 引用与回收

- ID 用于冲突检测、清单管理和诊断，Service 仍按令牌对象引用寻址。插件定义对象引用用于卸载，不能靠重建同 ID 对象绕过身份检查。
- 可卸载插件保留原始定义引用直至摘除。常驻插件可用 ID 集合与 `WeakMap<PluginDefinition, string>` 识别原始引用，避免为查询长期保存整个定义。混合插件的挂载记录只需 ID、清理钩子及必要的状态。
- 注册结束后断开 Registrar 对收集器的引用。初始装配结束后不保留完整 `CollectedPlugin`、`BootUnit`、依赖图或已经执行的挂载回调。保留业务主动捕获的服务与待执行的生命周期钩子。沿用现有启动后释放 `onStart`、停机后释放剩余钩子的约束。
- 调用者持有定义或快照数组时相应引用仍可达。GC 验证应隔离这些外部持有者，覆盖注册失败、撤销上下文被保留、混合插件和反复挂载的情况。

## 7. Half 如何接入

[Half](./half.md) 负责文件系统、模块加载与[配置预检](./config.md)。Zero 接收内存中的定义，直接使用 Zero 的应用无需提供清单。

```text
apps/example/
├── main.ts
├── config.toml
├── shared/commands.ts
└── plugins/
    ├── core/
    ├── greeting/
    └── ping/
        ├── manifest.json
        └── plugin.ts
```

```json
{
  "id": "ping",
  "name": "连通性测试",
  "version": "1.0.0",
  "description": "注册 ping 命令"
}
```

建议首版清单仅要求 `id`，其余展示字段可选。清单不重复声明 Service 依赖、静态或动态类别及热卸载能力。插件 ID 取自清单，目录改名不改变配置键。

1. 合并 Half 内置插件、显式定义和扫描结果。建议按内置、显式、扫描的顺序排列，扫描按根目录配置顺序及直接子目录名称排序。先检查所有候选身份冲突，报错列出来源。
2. 按清单 ID 读取 `[plugins]` 开关。禁用的扫描插件不导入其 `plugin.ts`，不要求其业务配置。显式传入的已导入模块只能跳过注册。跨插件共享契约放在独立、无副作用的模块，避免间接导入其他插件入口。
3. 加载已启用模块并检查默认导出为函数，完成配置预检。按最终顺序生成 `{ id: manifest.id, register: module.default }`。Half 保存可供后续操作的稳定定义引用，避免每次卸载重新组装对象。
4. 调用一次 `await host.boot(plugins)`，再调用 `await host.start()`。遇到初始挂载失败时由 Zero 完成其作用域和静态资源的回滚，Half 负责收尾自身持有的外部资源。
5. 运行期若提供按 ID 操作的管理入口，由 Half 找到原始定义再调用 Host。首次启用已禁用插件时仍需完成模块加载和配置校验。若得到 `PLUGIN_REQUIRES_BOOT`，告知需要重启。重新挂载已有模块不会自动加载磁盘上的新版代码。

文件扫描、配置 Schema 的具体导出格式和管理命令属于 Half 后续设计。此提案不要求先实现这些能力才能重构 Zero。

## 8. 迁移与实施顺序

### 8.1 使用方迁移

| 现有用法 | 目标写法 |
| --- | --- |
| `defineStaticPlugin(id, register)` | `{ id, register }` |
| `boot.provide(token, spec)` | `r.service(token, spec)`，保留 `create` 和依赖推断 |
| `boot.run(name, spec)` | `r.task(name, spec)`，保留 `execute` 和任务名唯一性检查 |
| `defineDynamicPlugin(id, mount)` | `{ id, register(r) { r.ext(mount); } }` |
| `StaticPluginDefinition`、`DynamicPluginDefinition`、`AnyPluginDefinition` | `PluginDefinition` |
| `BootRegisterContext` | `Registrar` |
| `await host.boot(base)` 后立即 `host.mountAll(extra)` | 若希望初始失败整体回滚，改用 `await host.boot([...base, ...extra])` |
| 希望可选扩展挂载失败后保留基础服务 | 仍可在 `boot` 成功后单独 `mount` 或 `mountAll`，由调用方决定是否继续启动 |
| `mountedPlugins()`、按两组快照枚举插件 | 用 `removablePlugins()` 获取可卸载引用，用 `inspect().plugins` 获取完整列表 |

合并启动批次时，旧的静态插件顺序和旧的动态挂载顺序可以分别保留。若迁移中把两个旧 ID 合成一个，务必复核管道优先级、重复的任务名和清理顺序。插件身份合并属于应用决策，框架不自动猜测。

### 8.2 仓库改动建议

建议按下面的依赖顺序开发，在同一破坏性版本中切换公共 API。中间步骤可用测试辅助函数适配旧用例，最终移除旧定义和适配，不长期维护两套协议。

| 步骤 | 主要位置 | 完成条件 |
| --- | --- | --- |
| 1. 提取声明收集 | [Layer 0](../../packages/zero/src/layer0/)、[scope.ts](../../packages/zero/src/layer1/scope.ts)、[validate.ts](../../packages/zero/src/layer1/validate.ts) | 收集器可独立验证，保留 Service 泛型约束、声明顺序和撤销语义 |
| 2. 分离执行器 | [static_runtime.ts](https://github.com/escyezi/uniz/blob/0ca17edc2fea49fd32ebb0d4f52801fa596b2f9b9e8b2dda778e35488dcfdcb4/packages/zero/src/layer1/static_runtime.ts)、[dynamic_runtime.ts](https://github.com/escyezi/uniz/blob/0ca17edc2fea49fd32ebb0d4f52801fa596b2f9b9e8b2dda778e35488dcfdcb4/packages/zero/src/layer1/dynamic_runtime.ts) | 前者消费已收集单元，后者消费挂载回调序列。二者都不再次调用 register |
| 3. 统一宿主操作 | [host.ts](../../packages/zero/src/layer1/host.ts)、[errors.ts](../../packages/zero/src/layer1/errors.ts)、[observer.ts](../../packages/zero/src/layer1/observer.ts) | 完成初始提交、运行期准入、身份查重、错误归并及快照变更 |
| 4. 迁移 Layer 2 与公开导出 | [蓝图辅助函数](../../packages/zero/src/layer2/_internal/blueprint.ts)、scoped、pipeline、event_bus、各层 index | `attach(r)` 接受 Registrar，蓝图辅助函数通过 `r.service()` 声明服务。执行期仍使用原 MountContext 和 DisposeScope。更新 JSDoc、各层 README、类型断言和精确导出测试 |
| 5. 回归与示例 | [测试目录](../../packages/zero/test/)、[验证套件](../../packages/zero/test/verification/) | 用第 2 节的最小案例验证新契约，更新状态机模型和跨运行时示例，完成下列验收 |

当前 Layer 0 运行时导出有三个函数。按本方案移除两个插件构造函数后只剩 `defineService`。新接口均为类型导出。同步更新 [zero_dependencies_test.ts](../../packages/zero/test/boundary/zero_dependencies_test.ts) 的预期，继续验证零依赖、分层和导出范围。

## 9. 验收与风险

优先用公开 Host、Layer 2 注册表和可观察的事件顺序验证。以下为实施后的验收目标。

| 场景 | 预期结果 |
| --- | --- |
| 多 Host 和反复注册 | 同一模块在两个 Host 中的状态相互隔离，每次注册调用一次，重新挂载得到新状态 |
| 类型边界 | `service` / `task` 推断必填与可选依赖，Registrar 无法直接获取服务或登记清理，MountContext 无法声明 Service |
| 输入与撤销 | 重复 ID 或引用在首个 register 前失败。数组被修改不改变当前批次，属性只读取一次。同步和异步越界调用均被拒绝 |
| 依赖图 | 重复 Service、重复任务名、缺失依赖和依赖环仍在执行前发现。相同 ID 的不同令牌不会隐式匹配 |
| 混合插件 | 同 ID 的服务和挂载作用域共存，挂载时可用自己的 Service，`onStop` 仍可用扩展。按引用单独卸载被拒绝 |
| 整批预检 | `mountAll` 末项声明启动单元时，前面的挂载回调调用次数为零 |
| 挂载中途失败 | 第二个回调失败时同插件前序注册全部撤销，再逆序回滚本批次。既有扩展仍可用 |
| 初始挂载失败 | `booted` 从未对外可见，无 `onStop`。即使挂载清理和静态清理同时失败，仍只有一个框架错误包装且 cause 是主异常 |
| 状态与取消 | 运行七态操作矩阵，覆盖观察者重入、启动取消、部分启动、并发停机以及跳过 start |
| 身份与回收 | 同 ID 新对象不能卸载旧实例。撤销后的上下文、已卸载插件与执行过的闭包不被 Host 意外保留 |
| Half 接入 | 后续验证禁用扫描入口不执行模块顶层代码，清单冲突在入口导入前失败，初始插件不会重复挂载 |

实施后在 `uniz/` 运行 `bun run lint` 和 `bun run test`，同步更新图性质、状态机、异步交错及 GC 验证用例。实际执行行为以新测试和公开文档为准。

### 建议评审时优先确认

1. **初始挂载失败是否应该终止整个启动？** 建议将初始挂载合并到 `boot`，需要故障隔离的可选插件可在其成功后单独挂载。
2. **如何处理空注册函数？** 建议拒绝空声明。若迁移中普遍需要按条件完全跳过注册，可考虑将空插件定义为无操作，并补充其 ID 与卸载语义。
3. **观测 API 是否需要过渡期？** 建议统一插件快照并将引用查询更名。如已有外部消费者，可先保留旧查询的过渡别名，避免同时维护两套执行逻辑。
