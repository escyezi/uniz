# @escyezi/zero

零外部依赖的插件框架。通过 **静态单值 Service（声明式依赖静态编排、启动后冻结绑定表）**、**动态同步热插拔插件（命令式 `use` 读取冻结表）** 与 **三层对称嵌套宿主生命周期**，将基础装配、动态能力挂载与运行期开闸排空彻底解耦。

---

## 核心概念

Layer 0 只包含 3 个无状态、零运行期校验的契约原语：`defineService`、`defineStaticPlugin`、`defineDynamicPlugin`（运行期参数与结构校验统一收口在 Layer 1 宿主入口）。框架内核不内置通用扩展点（`ExtensionPoint` / `LiveExtension` / `useN`）抽象。

| 维度 | 静态插件（`defineStaticPlugin`） | 动态插件（`defineDynamicPlugin`） |
| --- | --- | --- |
| 定位 | 提供静态单值 Service 或执行静态启动任务，负责启动期基础装配与运行期开闸/排空 | 消费已就绪的静态 Service，向其注册动态能力 |
| 注册 / 挂载 | 同步 `register(boot)` 声明 `provide` / `run` 及 `deps` / `optDeps`，静态校验与拓扑排序后再异步执行 | 纯同步 `mount(ctx)`，无异步半挂载中间态 |
| Service 读取 | 通过 `deps` / `optDeps` 声明，就绪后挂在 `ctx.deps` / `ctx.optDeps` 上注入 `create` / `execute` | 运行期同步 `ctx.use(svc)` / `ctx.tryUse(svc)`（按对象引用读取冻结表） |
| 能力提供 | `boot.provide(svc, spec)` 提供唯一单值 Service；`boot.run(name, spec)` 注册具名纯消费静态任务 | 不能发布新 Service；直接调用静态 Service 暴露的注册方法 |
| 生命周期 | 支持异步 `onStart`（正拓扑 + FIFO）、`onStop`（逆拓扑 + LIFO，动态插件卸载**之前**）与 `onDispose`（逆拓扑 + LIFO，动态插件卸载**之后**） | 运行期可反复挂载与卸载（纯同步，LIFO `onDispose`；无异步 `onStart` / `onStop`） |

**宿主三层严格对称嵌套生命周期**（宿主本身完全领域无关，不耦合具体业务 Service）：

```text
[1. boot: create / execute（建静态底层资源 & 注册静态能力） ]  ← 外层开
  [2. mount: 动态插件同步挂载（挂命令/工具/中间件/监听者）   ]  ← 中层开
    [3. host.start(): 静态 onStart（开外部入口 / 后台循环） ]  ← 内层开
            ════════════ RUNNING ════════════
    [3'. shutdown Stage 1: 静态 onStop（关入口 / 排空在途） ]  ← 内层关
  [2'. shutdown Stage 2: 动态插件同步 LIFO 卸载             ]  ← 中层关
[1'. shutdown Stage 3: 静态 onDispose（销毁底层资源与能力） ]  ← 外层关
```

1. **`boot`（静态装配，进入 `"booted"`）**：
   - ① 同步收集全部静态插件的 `boot.provide` 与 `boot.run`；
   - ② 在执行任何异步工厂前完成**零副作用静态校验**（`id` 格式、对象引用与 `service.id` 唯一性、缺失必填依赖、有效依赖图环检测）与**拓扑排序**；
   - ③ 按拓扑顺序异步执行全部 `create` 与 `execute`（若任一单元失败，立即按逆拓扑 + 单元内 LIFO 异步回滚 `onDispose`，不触发 `onStop`），完成后冻结 **Service 绑定表**并进入 `"booted"`。
2. **`mount` / `unmount`（动态热插拔，在 `"booted"` 与 `"running"` 均可用）**：同步挂载初始动态插件（按 `ServiceDefinition` 对象引用从已冻结绑定表同步读取 Service 并注册动态能力；开闸进入 `"running"` 后仍可随时继续热插拔 `mount` / `unmount`）。
3. **`start(options?)`（可选运行期开闸，`"booted" -> "starting" -> "running"`）**：
   - 按静态拓扑序 + 单元内 FIFO 串行执行静态单元注册的 `onStart(signal)`（开启 HTTP/WS/Bot 监听、启动定时/轮询 Worker 等）；
   - 不注册 `onStart` / `onStop` 的轻量宿主（CLI、单元测试、纯库宿主）可直接跳过 `host.start()`，在 `"booted"` 态完成 `mount` / `use` / `shutdown`。
4. **`shutdown(options?)`（三段逆序停机）**：
   - ① **Stage 1（`onStop`）**：仅当已进入过 `host.start()` 时，严格按逆拓扑序 + 单元内 LIFO 异步执行已进入单元的 `onStop(signal)`（关外部入口、排空在途请求与会话，此时动态插件与静态底层资源均**仍存活**）；
   - ② **Stage 2（动态卸载）**：逆序同步卸载全部已挂载动态插件；
   - ③ **Stage 3（`onDispose`）**：严格按静态依赖图**逆拓扑顺序**（单元内 LIFO）异步执行静态 `provide` / `run` 注册的 `onDispose`（关闭数据库连接池、存储等底层资源）。

### `onStart` / `onStop` / `onDispose` 边界对照与防误用规范

| 维度 | `ctx.onStart(hook)` | `ctx.onStop(hook)` | `ctx.onDispose(hook)` |
| --- | --- | --- | --- |
| **所属层级** | 内层开（运行期开闸） | 内层关（运行期停入口与排空） | 外层关（静态资源与能力销毁） |
| **触发条件** | 调用 `host.start()` | `host.shutdown()` 或 `host.start()` 失败回滚（**仅当已进入 `host.start()`**） | `host.shutdown()` 或 `host.boot()` 失败回滚（**无论是否调用过 `start()`**） |
| **执行顺序** | 正拓扑序 + 单元内 FIFO | 逆拓扑序 + 单元内 LIFO | 逆拓扑序 + 单元内 LIFO |
| **相对动态插件位置** | 动态插件初始 `mountAll` **之后** | 动态插件 `unmount` **之前**（动态命令/工具/中间件/监听者**仍存活**） | 动态插件 `unmount` **之后**（动态插件已全部卸载） |
| **相对底层静态资源** | 静态服务均已冻结就绪 | 底层静态资源（DB/存储/连接池）**仍存活** | 按逆拓扑依次关闭底层静态资源 |
| **参数签名** | `(signal: AbortSignal) => void \| Promise<void>` | `(signal: AbortSignal) => void \| Promise<void>` | `() => void \| Promise<void>`（兼容 `DisposeScope`） |
| **典型用途** | 开启 HTTP/WS/Bot 监听、启动定时/轮询 Worker、建立需要全员就绪的运行态连接 | 停止接收新请求/新任务、排空在途请求与会话、停止后台 Worker 与出站连接 | 关闭数据库连接池/文件句柄/本地存储、以及 `ScopedMap`/`Pipeline`/`EventBus` 通过 `DisposeScope` 挂入的静态能力反注册 |

**常见误用反例**：
1. **把 HTTP 关停 / 在途请求排空写进 `onDispose`**：`onDispose` 运行时动态插件已全部卸载，在途请求会打穿空注册表/空管道；此类逻辑一律放 `onStop`。
2. **把 DB 连接池关闭 / `boot` 阶段申请的底层资源清理写进 `onStop`**：若 `boot()` 失败回滚或在 `"booted"` 态未调用 `start()` 即 `shutdown()`，`onStop` 不会执行，导致句柄泄漏；底层资源销毁一律放 `onDispose`。
3. **在 `create()` 中直接开启外部入站流量**：`boot()` 期间动态插件和同级 `boot.run` 尚未就位，开闸动作应放 `onStart`，对称关停放 `onStop`。
4. **把“先停入站、再排空业务、最后关出站”揉在同一 Boot Unit**：利用静态依赖图在同一插件内拆成上游 `boot.provide(platformClient)` 与下游 `boot.run("platform-ingress", { deps: { platform, agent } })`，由拓扑序自动保证“最后开入站、最先关入站、最后关出站”（无依赖关系的同级节点按注册逆序串行执行 `onStop`，轻量“停入站”节点应放在慢排空节点之后注册以便逆序先停）。
5. **在 `onStop` 中假定同一单元的 `onStart` 必然已完整成功**：当该单元自身的 `onStart` 中途抛错或被取消时，其 `onStop` 仍会执行以回滚半启动状态，须判空容错（如 `server?.close()`）。
6. **在运行期请求处理回调内每次动态调用 `host.use(svc)`**：调用 `host.shutdown()` 后宿主立刻切入 `"shutting_down"`，此时 `host.use()` / `host.tryUse()` 立即抛 `INVALID_PHASE`；服务引用应在 `boot`（`ctx.deps`/`ctx.optDeps`）或 `mount`（`ctx.use`/`ctx.tryUse`）阶段捕获，这些引用在 `onStop` 排空期间全程存活。

**扩展点归属在具体 Service 上**：
- 某项动态能力究竟是单值还是多值、如何按业务 key 去重（如命令名冲突）、卸载/变更时是否广播通知，均由持有它的静态 Service 自行定义与校验。
- 推荐 Service 的注册方法接收框架导出的 `DisposeScope`（`BootContext` 与 `MountContext` 均自动满足），在注册时直接把同步反注册回调挂到 `scope.onDispose(...)`，从而支持静态与动态插件共同注册，并在卸载、停机或中途抛错回滚时自动清理，且禁止上下文撤销后再偷偷注册。
- 若消费方与贡献方双方都需要独立热插拔，可将“注册表本身”拆成极薄的静态 Service，双方都作为动态插件挂载到该静态注册表上，彻底避免动态依赖图与级联卸载。

---

## 目录与使用约定

单个插件的目录结构约定（`plugin.ts` 必须位于插件根目录）：

```text
<plugin-root>/
├── service.ts      # 推荐：声明并具名导出本插件对外公开的 ServiceDefinition 与契约类型（供其他插件 import，宿主不扫描）
├── plugin.ts       # 必填，必须位于插件根目录：export default 导出唯一插件定义
└── ...             # 插件内部实现模块（目录结构自定）
```

1. **插件不允许打包**：插件以未打包的 ESM 源码/模块形式直接由宿主加载运行，禁止将 `@escyezi/zero` 或其他依赖内联打包进插件产物，确保同一 `service.ts` 在进程内为同一模块实例。
2. **`plugin.ts` 作为唯一宿主入口**：
   - 插件根目录的 `plugin.ts` 固定通过 `export default` 导出唯一一个 `defineStaticPlugin(...)` 或 `defineDynamicPlugin(...)` 返回值，宿主按固定相对路径加载，不扫描其他文件。
   - `plugin.ts` 顶层不要执行注册或 IO 副作用，所有初始化逻辑都写在回调内部。
3. **Service 定义、对象引用寻址与真正私有的内部 Service**：
   - 对外公开的 Service 令牌推荐放在插件根目录的 `service.ts` 中用 `defineService` 声明并具名导出，供其他插件通过常规 ES Module `import` 引用。
   - 运行时按 **`ServiceDefinition` 对象引用**寻址；同时 Layer 1 仍强制要求已注册 Service 的 `service.id` 全局唯一（重复提供同一引用或同一 `service.id` 均在注册期立即报错），用于错误诊断与日志。
   - 按对象引用寻址杜绝了“不同位置定义同名异型 `defineService` 导致的静默类型错配”。
   - **插件内共享底层资源**：
     - 仅当共享对象是**纯同步、无上游依赖、无需 `ctx.onDispose` 释放**的纯内存状态（如内部 `Map`）时，才直接在 `register(boot)` 闭包内共享；
     - 凡涉及**异步初始化、依赖上游 Service 或需要 `ctx.onDispose` 释放**的共享资源（如数据库连接池），应使用**不导出的局部私有 `defineService`**（定义在插件内部文件，不放进 `service.ts`，推荐 `<namespace>:_<name>` 命名约定，如 `"core:_pool"`）。因为运行时按对象引用寻址，外部插件既拿不到该引用，也无法通过拼写 `"core:_pool"` 越权访问，从而获得真正的引用级私有封装，同时纳入静态依赖图拓扑排序与逆拓扑释放。
4. **标识符、命名空间与版本演进**：
   - `service.id` 与 `plugin.id` 须为非空字符串（不含首尾空白），由 Layer 1 宿主入口在 `boot` / `mount` 时统一校验（Layer 0 构造原语本身不做运行期校验）。
   - 推荐公开 `service.id` 采用 `<namespace>:<name>` 命名空间格式（不要求与 `package.json` 包名严格一致，如 `"core:db"`、`"cli:commands"`、`"ui:theme"`），**直接手写字符串字面量**；内部私有 Service 推荐使用 `<namespace>:_<name>`（如 `"core:_pool"`）。
   - 当 Service 契约发生不兼容变更时，通过升级大版本后缀隔离（如 `"core:db@2"`）。

---

## 定义 Service（`service.ts`）

```ts
import {
  defineService,
  type DisposeScope,
  type ServiceImplementation,
} from "@escyezi/zero";

export interface AppConfig {
  readonly dsn: string;
}

export interface DbService {
  query(sql: string): string;
}

export interface AuditService {
  record(event: string): void;
}

export interface Command {
  readonly name: string;
  run(args: string[]): void;
}

export interface CommandService {
  register(scope: DisposeScope, cmd: Command): void;
  list(): readonly Command[];
}

export interface ThemeService {
  set(scope: DisposeScope, theme: string): void;
  current(): string;
}

/** 静态单值 Service 定义（按对象引用寻址，由至多一个静态插件提供，启动后冻结绑定表） */
export const configService = defineService<AppConfig>("core:config");
export const dbService = defineService<DbService>("core:db");
export const auditService = defineService<AuditService>("core:audit");
export const commandService = defineService<CommandService>("cli:commands");
export const themeService = defineService<ThemeService>("ui:theme");

/** 可从 Service 定义反推实现类型 */
export type DbImpl = ServiceImplementation<typeof dbService>;
```

类型约束：

- `ServiceDefinition<T>` 对实现类型 `T` 保持**不变（invariant）**，不支持协变或逆变赋值。
- `ServiceDefinition<T>` 通过必选幽灵字段与普通对象隔离，`AnyServiceDefinition` 或手写 `{ id: "core:db" }` 均无法隐式赋值给 `ServiceDefinition<T>`，也无法传入 `deps` / `optDeps`、`provide` 或 `use`。

---

## 编写静态插件（`defineStaticPlugin`）

静态插件分为**同步声明**与**静态图校验 + 拓扑异步执行（`boot`）**两步：宿主先收集全部静态插件的 `boot.provide` 与 `boot.run`，在执行任何工厂前完成零副作用的缺依赖校验、环检测与拓扑排序，再按拓扑顺序依次执行 `create` / `execute`，并在 `boot` 结束前冻结绑定表。

```ts
import {
  defineService,
  defineStaticPlugin,
  type DisposeScope,
} from "@escyezi/zero";
import {
  auditService,
  type Command,
  commandService,
  configService,
  dbService,
} from "./service.ts";

// 仅本插件内部共享的私有 Service（不导出，按对象引用隔离，外部无法通过 id 字符串访问）
const poolService = defineService<DbPool>("core:_pool");

export default defineStaticPlugin("core", (boot) => {
  // 1. 内部共享的异步资源作为私有 Service 注册，拥有独立的 BootContext 与逆拓扑释放顺序
  boot.provide(poolService, {
    deps: { config: configService },
    create: async (ctx) => {
      const pool = await openPool(ctx.deps.config.dsn);
      ctx.onDispose(() => pool.close());
      return pool;
    },
  });

  // 2. 对外公开 Service 声明依赖（停机时保证严格晚于依赖方关闭 pool）
  boot.provide(dbService, {
    deps: { pool: poolService },
    create: ({ deps: { pool } }) => createDbService(pool),
  });

  // 3. 可同时声明 deps 与 optDeps（未注册的可选依赖在 ctx.optDeps 中为 undefined）
  boot.provide(auditService, {
    deps: { pool: poolService },
    optDeps: { config: configService },
    create: (ctx) => {
      const buffer = createAuditBuffer(ctx.deps.pool, ctx.optDeps.config?.dsn);
      ctx.onDispose(() => buffer.flush());
      return createAuditService(buffer);
    },
  });

  // 4. 无依赖的可扩展 Service（校验 -> 挂 onDispose -> 写入，按条目引用精准删除）
  boot.provide(commandService, {
    create: () => {
      const commands = new Map<string, { readonly owner: string; readonly cmd: Command }>();
      return {
        register(scope: DisposeScope, cmd: Command): void {
          const existing = commands.get(cmd.name);
          if (existing) {
            throw new Error(
              `Command "${cmd.name}" already registered by "${existing.owner}".`,
            );
          }
          const entry = { owner: scope.id, cmd };
          // 先挂钩 onDispose：若 scope 已撤销，这里会立刻抛错且不污染状态
          scope.onDispose(() => {
            if (commands.get(cmd.name) === entry) {
              commands.delete(cmd.name);
            }
          });
          commands.set(cmd.name, entry);
        },
        list(): readonly Command[] {
          return [...commands.values()].map((entry) => entry.cmd);
        },
      };
    },
  });

  // 5. 纯消费静态启动任务（不发布新 Service，复用同一套依赖校验、拓扑执行与逆拓扑释放）
  boot.run("register-builtin-commands", {
    deps: { commands: commandService, db: dbService },
    execute: (ctx) => {
      const { commands, db } = ctx.deps;
      commands.register(ctx, {
        name: "ping",
        run: () => {
          db.query("SELECT 1");
        },
      });
    },
  });
});
```

静态插件约束：

- `register(boot)` 必须**同步**完成，仅用于调用 `boot.provide(...)` 与 `boot.run(...)`，返回后 `boot` 立即撤销；若误传 `async` 函数返回 thenable，Layer 1 运行期应立即抛错拒绝。
- 每个 Service 至多由一个静态插件通过 `boot.provide(service, spec)` 提供：同一 `ServiceDefinition` 引用或同一 `service.id` 重复注册均在注册期立即报错。
- 每次 `boot.run(name, spec)` 必须提供非空且不含首尾空白的 `name`，同一静态插件内禁止 `boot.run` 重名（不同插件间允许同名，按 `plugin.id` 隔离），用于依赖环诊断、生命周期事件、快照与清理错误归属。
- 若 `deps` 中存在未注册的 Service，或有效依赖图（全部 `deps` + 已注册的 `optDeps`）存在循环依赖（含自依赖），Layer 1 必须在**执行任何 `create` / `execute` 之前**报错（零副作用）。
- `optDeps` 中未注册的 Service 在 `ctx.optDeps` 中为 `undefined`；若已注册，则正常参与拓扑排序与环检测，确保停机时释放顺序严格正确。
- `BootContext` 包含 `id`、只读冻结依赖快照 `deps` / `optDeps` 以及异步 `onStart` / `onStop` / `onDispose`（不提供 `use` / `tryUse`）；三者的钩子注册权限均在所属 `create` / `execute` settle 后立即撤销，建议在回调体内取出依赖引用，不要长期缓存 `ctx` 到异步回调外复用。
- 若 `boot` 期间任一 `create` / `execute` 失败，整体 `boot` 失败；Layer 1 按静态依赖图**严格逆拓扑顺序 + 单元内 LIFO** 执行异步回滚 `onDispose`（不触发 `onStop`），保证下游资源（含 `boot.run`）严格先于上游依赖释放。
- `boot` 阶段不内置跨插件多贡献者聚合：若某可扩展静态 Service（如 `commandService`、`pipeline`、`eventBus`）同时接收静态与动态注册，消费其完整集合的操作应在 `boot` 与初始 `mountAll` 全部完成后（例如 `ctx.onStart` 或运行期请求中）读取，避免在 `boot` 中途读到受拓扑顺序影响的残缺集合。

---

## 编写动态插件（`defineDynamicPlugin`）

动态插件在所有静态插件完成 `boot` 并冻结 Service 绑定表后挂载，整个 `mount` / `unmount` 过程保持**纯同步**，继续使用命令式 `ctx.use` / `ctx.tryUse` 按对象引用同步读取已就绪的静态 Service，确保热插拔没有异步半挂载中间态。

```ts
import { defineDynamicPlugin } from "@escyezi/zero";
import {
  commandService,
  configService,
  dbService,
  themeService,
} from "../core/service.ts";

export default defineDynamicPlugin("feature", (ctx) => {
  // 按对象引用同步读取已就绪的静态 Service
  const db = ctx.use(dbService);
  const optionalConfig = ctx.tryUse(configService);
  const commands = ctx.use(commandService);
  const theme = ctx.tryUse(themeService);

  // 向静态 Service 注册动态能力（内部绑定 ctx.onDispose，卸载或回滚时自动摘除）
  commands.register(ctx, {
    name: "hello",
    run: (args) => {
      const currentTheme = theme?.current() ?? "default";
      db.query(`${currentTheme}:${args.join(" ")}:${optionalConfig?.dsn ?? ""}`);
    },
  });

  // 注册自身副作用资源（定时器、监听器、AbortController 等）的同步清理
  const timer = setInterval(() => {
    /* ... */
  }, 5_000);
  ctx.onDispose(() => clearInterval(timer));
});
```

动态插件约束：

- `mount(ctx)` 与动态 `onDispose` 回调均为纯同步函数；不要在 `mount` 中做异步等待，若运行期检测到返回 thenable 应立即抛错并回滚。
- `ctx` 在 `mount` 返回后立即撤销：所有 Service 依赖与能力注册必须在 `mount` 执行期间完成，切勿在事件回调或定时器中复用 `ctx`。
- `ctx.onDispose(...)` 可多次调用；卸载或 `mount` 中途抛错回滚时按 LIFO 顺序执行。

---

## 可扩展 Service 写法与 `ScopedMap` 参考范式

所有接收 `DisposeScope` 的注册方法都必须严格遵守**三步安全顺序**：

1. **先校验参数与冲突**：如果校验失败直接抛错，避免提前注册的 `onDispose` 在回滚时误删已有条目；
2. **再挂 `scope.onDispose`（且按条目引用精准删除）**：若 `scope` 已撤销，此处立刻抛错且不污染状态；清理时比对条目引用而非按 key 盲删，避免覆盖场景误删其他插件的条目；
3. **最后写入内部状态**：确保此步骤不会再抛错。

如果应用中存在多个按 key 唯一注册的注册表类 Service（如命令表、工具表、平台表），可在业务或工具层抽一个 ~25 行的 `ScopedMap` 内部辅助类统一封装上述三步顺序（**该辅助类属于业务/工具层可选实现细节，不进入 Layer 0 插件契约**）：

```ts
import type { DisposeScope } from "@escyezi/zero";

export class ScopedMap<K, V> {
  readonly #entries = new Map<K, { readonly owner: string; readonly value: V }>();

  register(scope: DisposeScope, key: K, value: V): void {
    const existing = this.#entries.get(key);
    if (existing) {
      throw new Error(
        `Key "${String(key)}" already registered by "${existing.owner}".`,
      );
    }
    const entry = { owner: scope.id, value };
    scope.onDispose(() => {
      if (this.#entries.get(key) === entry) {
        this.#entries.delete(key);
      }
    });
    this.#entries.set(key, entry);
  }

  get(key: K): V | undefined {
    return this.#entries.get(key)?.value;
  }

  values(): V[] {
    return [...this.#entries.values()].map((entry) => entry.value);
  }
}
```

结合 Layer 0 原生 `ctx.onStart` / `ctx.onStop`，应用级的开闸启停与优雅排空直接由 `Host` 统一编排，无需额外声明业务 `LifecycleService`：

```ts
// 宿主入口编排示例（单一 Host 状态机 + 三层对称嵌套生命周期）
await host.boot(staticPlugins);                              // 1. 静态装配并冻结绑定表 -> "booted"
host.mountAll(initialDynamicPlugins);                        // 2. 同步挂载初始动态插件
await host.start({ signal: AbortSignal.timeout(10_000) });   // 3. 按拓扑序执行静态 onStart 开闸 -> "running"

// 收到退出信号后（单一调用完成三段逆序停机）：
await host.shutdown({ signal: AbortSignal.timeout(15_000) });
// Stage 1: 逆拓扑执行静态 onStop(signal)（停入口并排空在途，动态插件与底层静态资源均存活）
// Stage 2: 逆序同步卸载全部动态插件
// Stage 3: 逆拓扑异步释放静态 onDispose（关闭 DB/存储等底层资源）
```

---

## 上下文能力速查

| 上下文 | 所属阶段 | Service 读取 | 能力注册 | 生命周期钩子 | 撤销时机 |
| --- | --- | --- | --- | --- | --- |
| `BootRegisterContext` | 静态 `register`（同步） | — | `provide(svc, spec)` / `run(name, spec)` | — | `register` 返回后 |
| `BootContext` | 静态 `create` / `execute`（异步） | 通过 `deps` / `optDeps` 声明并挂在 `ctx.deps` / `ctx.optDeps`（冻结只读快照） | — | `onStart`（正拓扑 + FIFO）、`onStop`（逆拓扑 + LIFO，卸载动态插件前）、`onDispose`（逆拓扑 + LIFO，卸载动态插件后），均可异步 | `onStart` / `onStop` / `onDispose` 注册权限在当前回调 settle 后撤销 |
| `MountContext` | 动态 `mount`（同步） | 同步 `use(svc)` / `tryUse(svc)`（按对象引用） | — | `onDispose`（同步，LIFO；不支持异步 `onStart`/`onStop`） | `mount` 返回后 |

> `BootContext` 与 `MountContext` 均继承最小清理作用域接口 `DisposeScope`（`readonly id: string` + 同步 `onDispose(hook: () => void): void`），便于可扩展 Service 统一接收静态与动态插件的注册。

---

## 包分层与当前进度

包内通过 **Sheriff（`sheriff.config.ts`）** 强制每层仅经 `index.ts` 对外暴露公开门面，并严格限制单向依赖方向（`layer0` 无依赖 ← `layer1` ← `layer2`），由 `src/index.ts` 统一聚合导出为 `@escyezi/zero`：

- **`src/layer0` Layer 0（已完成）**：彻底无状态、零运行期校验的契约与原语（经 `layer0/index.ts` 导出 `service.ts`、`context.ts`、`plugin.ts`，含 `BootContext.onStart` / `onStop` 与 `LifecycleHook`），供所有插件直接依赖。
- **`src/layer1` Layer 1（已完成）**：纯内存运行时引擎（详见 [../layer1/README.md](../layer1/README.md)，经 `layer1/index.ts` 暴露公开 API），负责入口校验、静态依赖图零副作用校验与拓扑排序、按拓扑序异步执行 `create` / `execute` 与回滚、冻结绑定表、动态插件同步挂载/卸载宿主、原生 `host.start()` 开闸激活与三段逆序 `shutdown()` 编排（含 `AbortSignal` 透传、启动中断与清理错误聚合）。
- **`src/layer2` Layer 2（已完成核心组合原语）**：零外部依赖的纯内存通用基础组件层（详见 [../layer2/README.md](../layer2/README.md)，含 `scoped`、`derived`、`pipeline`、`event_bus`），仅允许消费 `layer0/index.ts` 与 `layer1/index.ts` 公开能力，并由 `src/index.ts` 统一对外重导出。

### 文档修订记录
- **并入原生应用生命周期（`onStart` / `onStop` / `host.start()`）**：将原 `LifecycleService` 外置范式沉淀为 Layer 0 `BootContext.onStart` / `onStop` 与 Layer 1 `Host` 三层对称嵌套生命周期，同时保持 `DisposeScope` 与 `MountContext` 零改动，从类型系统上杜绝动态插件注册异步排空钩子。
