# 应用生命周期设计方案 A：扩展 Layer 0 / Layer 1 `Host` 原生能力

状态：方案对比草案（与 [方案 B](./lifecycle-option-b-app.md) 并列对比，尚未定稿）  
日期：2026-12-18  
涉及层级：`packages/zero/src/layer0/`、`packages/zero/src/layer1/`  

---

## 1. 核心理念

把“开闸启动（`start` / `open`）”与“优雅排空（`closeAdmission` / `stop`）”视为 **`Host` 生命周期本身不可分割的一部分**，而不是挂在 `Host` 旁边的第二个独立状态机。

其根本出发点是 `@escyezi/zero` 现有的结构约束：
- 静态 `boot` 阶段：动态插件尚未挂载、同级 `boot.run` 尚未全部完成，静态服务**不能**在 `create()` 中提前对外开闸；
- 停机 `shutdown` 阶段：Layer 1 会先同步卸载全部动态插件，再逆拓扑销毁静态服务，因此静态服务**不能**在 `onDispose()` 中依赖动态插件去排空在途请求。

因此，`Host` 原本的 3 步生命周期（`boot → mount → shutdown`）自然补全为 **4 步闭环**：

1. **`boot(staticPlugins)`**：静态依赖图校验、拓扑装配与冻结服务绑定表（只建对象、连底层存储，不开外部流量）；
2. **`mount` / `mountAll`**：同步挂载初始动态插件（把路由、工具、命令、中间件、监听者装进静态注册表/管道/事件总线）；
3. **`start(options?)`**（新增，可选）：按静态拓扑序先预热内部运行态（`start`），再统一对外开闸（`open`）；
4. **`shutdown(options?)`**（增强为 4 段逆序）：① 逆拓扑关闭准入（`closeAdmission`）→ ② 逆拓扑排空并停止运行态（`stop`，此时动态插件与底层资源仍完全存活）→ ③ 同步 LIFO 卸载全部动态插件 → ④ 逆拓扑异步释放静态 `onDispose`（关 DB/存储）。

> 对不需要开闸/排空的轻量宿主（如 CLI、纯库嵌入、单元测试），`start()` 可省略：`boot` 完成后进入 `"booted"` 态即可直接 `mount` / `use` / `shutdown`。

---

## 2. 公开 API 变更设计

### 2.1 Layer 0 变更（`src/layer0/context.ts`）

`DisposeScope` 与 `MountContext` **保持零变更**（动态插件依旧纯同步，从类型系统上杜绝动态插件注册异步排空钩子）。

仅在 `BootContext` 新增 1 个生命周期注册方法 `onLifecycle`（与 `onDispose` 一样，在所属 `create` / `execute` settle 后立即撤销）：

```ts
export type LifecycleHook = (signal: AbortSignal) => void | Promise<void>;

export interface LifecycleHooks {
  /**
   * 启动内部运行态（如预热工作器、建立出站连接）。
   * 此时尚未对外开放流量入口；按静态拓扑序（单元内 FIFO）串行执行。
   */
  readonly start?: LifecycleHook;

  /**
   * 对外开放准入（如 HTTP 监听、平台入站订阅、定时/轮询任务产出）。
   * 在全部单元的 `start` 完成后，按静态拓扑序（单元内 FIFO）串行执行。
   */
  readonly open?: LifecycleHook;

  /**
   * 关闭新流量与新任务准入（如就绪探针转 false、停监听、停产出新任务）。
   * 此时出站客户端、动态插件与静态底层资源均保持存活；按逆拓扑序（单元内 LIFO）串行执行。
   */
  readonly closeAdmission?: LifecycleHook;

  /**
   * 排空在途请求并停止运行态与出站连接。
   * 在全部单元的 `closeAdmission` 完成后，按逆拓扑序（单元内 LIFO）串行执行；
   * 此时动态插件与静态 `onDispose` 底层资源（DB/存储）仍保持存活。
   */
  readonly stop?: LifecycleHook;
}

export interface BootContext<
  TDeps = EmptyDeps,
  TOptDeps = EmptyDeps,
> extends DisposeScope {
  readonly deps: TDeps;
  readonly optDeps: TOptDeps;

  onDispose(hook: () => void | Promise<void>): void;

  /**
   * Registers application-level start/open/closeAdmission/stop hooks owned by this static boot unit.
   * Revoked once the owning `create` / `execute` callback settles.
   *
   * @throws {ZeroError} When `ctx` has been revoked or `hooks` is invalid.
   */
  onLifecycle(hooks: LifecycleHooks): void;
}
```

> **备选形态备注**：`ctx.onLifecycle({ start, open, closeAdmission, stop })` 也可拆为 4 个独立方法（`ctx.onStart` / `ctx.onOpen` / `ctx.onCloseAdmission` / `ctx.onStop`）。聚合为一个 `onLifecycle` 的优点是 `BootContext` 表面克制（只增 1 个方法），且同一服务的对称钩子视觉上天然聚在一起；多次调用 `ctx.onLifecycle(...)` 允许累加，启动按注册序（FIFO）、停机按逆序（LIFO）。

### 2.2 Layer 1 变更（`src/layer1/phase.ts` & `src/layer1/host.ts`）

```ts
export type HostPhase =
  | "created"
  | "booting"
  | "booted"         // 新增：静态装配完成、绑定表冻结，允许 mount/use，尚未开闸
  | "starting"       // 新增：正在执行 start -> open
  | "running"        // 已开闸对外服务，允许热插拔 mount/unmount/use
  | "shutting_down"  // 4 段逆序停机（closeAdmission -> stop -> dynamic unmount -> static dispose）
  | "stopped";

export interface HostStartOptions {
  /** 可选外部取消信号（如启动超时）；与 `shutdown()` 内部取消信号合并后透传给钩子。 */
  readonly signal?: AbortSignal;
}

export interface HostShutdownOptions {
  /** 可选外部取消信号（如停机排空超时）；透传给 `closeAdmission` 与 `stop` 钩子。 */
  readonly signal?: AbortSignal;
}

export interface Host {
  phase(): HostPhase;
  inspect(): HostSnapshot;

  boot(staticPlugins: readonly StaticPluginDefinition[]): Promise<void>;

  /**
   * 执行静态单元注册的 `start`（拓扑序）与 `open`（拓扑序）钩子，完成后进入 `"running"`。
   * 仅允许在 `"booted"` 阶段调用。
   * 若启动失败（或外部 signal 中止），自动逆序执行已进入单元的 `closeAdmission -> stop`
   * 及完整 `shutdown`（动态卸载 + 静态 `onDispose`），转入 `"stopped"` 并抛出原始失败原因。
   */
  start(options?: HostStartOptions): Promise<void>;

  mount(plugin: DynamicPluginDefinition): void;
  mountAll(plugins: readonly DynamicPluginDefinition[]): void;
  unmount(plugin: DynamicPluginDefinition): boolean;
  use<T>(service: ServiceDefinition<T>): T;
  tryUse<T>(service: ServiceDefinition<T>): T | undefined;
  mountedPlugins(): readonly DynamicPluginDefinition[];

  /**
   * 统一停机入口。
   * - `created`：直接转 `"stopped"`；
   * - `booted`：跳过 `closeAdmission`/`stop`，执行动态卸载 + 静态 `onDispose`；
   * - `starting`：立即中止启动 `signal`，等待当前在途钩子结算，跳过后续启动步骤，直接转入完整 4 段逆序停机；
   * - `running`：执行完整 4 段逆序停机（`closeAdmission` -> `stop` -> 动态卸载 -> 静态 `onDispose`）；
   * - `shutting_down`：复用同一次在途停机 Promise；
   * - `stopped`：幂等 resolve。
   */
  shutdown(options?: HostShutdownOptions): Promise<void>;
}
```

### 2.3 错误与可观测性扩展（`src/layer1/errors.ts` & `src/layer1/observer.ts`）

无需引入新的错误类，直接复用 `ZeroError`：
- `DisposeFailure` 扩展 `stage` 联合类型（或新增 `LifecycleFailure`）：
  - `"close_admission"` | `"stop"` | `"dynamic"` | `"static"`
  - 统一携带 `pluginId`、`unitKind`、`serviceId` / `runName`、`unitLabel`、`hookIndex`、`error`；
- `shutdown()` 中任一阶段的 `closeAdmission` / `stop` / 动态卸载 / 静态销毁失败均 **best-effort 不阻断后续阶段**，最终全部聚合到 `ZeroError("DISPOSE_FAILED")`；
- `start()` 失败且后续回滚也产生清理错误时，归口到 `ZeroError("ROLLBACK_FAILED")`（`cause` 为主启动异常，`details.failures` 包含全部排空/卸载/销毁失败）；
- `HostSnapshot`（`host.inspect()`）的 `BootUnitSnapshot` 增加 `lifecycleHookCount` 与 `lifecycleStatus`（`"idle" | "starting" | "started" | "opening" | "open" | "closing_admission" | "stopping" | "stopped"`）；
- `HostEvent` 新增 `start:start/end`、`lifecycle:unit:start/end`（标注 `stage: "start" | "open" | "close_admission" | "stop"`）。

---

## 3. 状态机与方法可用性矩阵

```mermaid
stateDiagram-v2
    [*] --> created
    created --> booting : boot()
    created --> stopped : shutdown()
    booting --> booted : 静态装配成功，绑定表冻结
    booting --> stopped : 静态装配失败并完成回滚
    booted --> starting : start()
    booted --> shutting_down : shutdown()（跳过排空，仅卸动态+关静态）
    starting --> running : start 与 open 全部完成
    starting --> shutting_down : shutdown() 中断启动 / 启动失败转入回滚
    running --> shutting_down : shutdown()（完整 4 段停机）
    shutting_down --> stopped : 停机与清理完成
    stopped --> [*]
```

### 各阶段方法可用性

| 方法 \ 当前态 | `created` | `booting` | `booted` | `starting` | `running`（空闲） | `running`（同步插件回调中） | `shutting_down` | `stopped` |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `phase()` / `inspect()` / `mountedPlugins()` | 允许 | 允许 | 允许 | 允许 | 允许 | 允许 | 允许 | 允许 |
| `boot()` | 执行 | 拒 `INVALID_PHASE` | 拒 `INVALID_PHASE` | 拒 `INVALID_PHASE` | 拒 `INVALID_PHASE` | 拒 `INVALID_PHASE` | 拒 `INVALID_PHASE` | 拒 `INVALID_PHASE` |
| `start()` | 拒 `INVALID_PHASE` | 拒 `INVALID_PHASE` | **执行** | 拒 `INVALID_PHASE` | 拒 `INVALID_PHASE` | 拒 `INVALID_PHASE` | 拒 `INVALID_PHASE` | 拒 `INVALID_PHASE` |
| `mount` / `mountAll` / `unmount` | 抛 `INVALID_PHASE` | 抛 `INVALID_PHASE` | **允许** | 抛 `INVALID_PHASE` | **允许** | 抛 `REENTRANT_OPERATION` | 抛 `INVALID_PHASE` | 抛 `INVALID_PHASE` |
| `use` / `tryUse` | 抛 `INVALID_PHASE` | 抛 `INVALID_PHASE` | **允许** | **允许** | **允许** | **允许** | 抛 `INVALID_PHASE` | 抛 `INVALID_PHASE` |
| `shutdown()` | 转 `stopped` | 拒 `INVALID_PHASE` | **2 段停机** | **中止启动并 4 段停机** | **4 段停机** | 拒 `REENTRANT_OPERATION` | 复用在途 Promise | 幂等 resolve |

> 观察者回调中（`onEvent` / `onEventError`）规则不变：仅允许 `phase()` / `inspect()` / `mountedPlugins()`，其余全部拒 `REENTRANT_OPERATION`。

---

## 4. 关键边界语义（核心细节）

### 4.1 被动排空单元（无 `start`/`open`，仅有 `closeAdmission`/`stop`）
在真实应用中，`Agent`、`MediaReader`、`ActiveModel` 往往不需要启动动作，只需要在停机时排空。
规则设计如下：
- `start()` 执行时，按拓扑序遍历全部静态单元 `0 .. N-1`：
  - **Pass 1（`start` 阶段）**：依次经过每个单元，标记该单元为 **entered**（即便它没有注册 `start` 钩子）；若有 `start` 钩子则按单元内 FIFO 串行执行；
  - **Pass 2（`open` 阶段）**：仅当 Pass 1 全部成功且未被中断，按拓扑序遍历全部单元，执行注册的 `open` 钩子；
- 停机/回滚时，**对所有已标记 entered 的单元**按严格逆拓扑序：
  - **Stage 1（`closeAdmission`）**：逆序执行所有 entered 单元的 `closeAdmission`（确保不变量：**任一单元执行 `stop` 之前，所有已进入单元的 `closeAdmission` 均已完成**）；
  - **Stage 2（`stop`）**：逆序执行所有 entered 单元的 `stop`；
  - **Stage 3（动态卸载）** → **Stage 4（静态 `onDispose`）**。

### 4.2 `starting` 期间收到 `shutdown()`（慢启动遇 SIGTERM）
1. `host.shutdown({ signal: stopSignal })` 立刻将内部 `startAbortController.abort()`（透传给当前正在 `await` 的 `start`/`open` 钩子）；
2. 状态切换至 `"shutting_down"`，等待当前在途的单个启动钩子 settle（不强行抛弃正在进行的资源初始化，避免泄漏）；
3. 跳过所有剩余未执行的 `start`/`open` 钩子；
4. 对所有已 entered 的单元（含刚才正在执行的那一个）执行完整 4 段逆序停机；
5. `host.start()` 返回的 Promise 以 `ZeroError("START_ABORTED")`（或外部 abort reason）reject，`host.shutdown()` 返回的 Promise 在 4 段停机完成后 settle。

### 4.3 `booted` 阶段 `mount` 后直接 `shutdown()`
轻量应用若从未调用 `host.start()`，停机直接跳过 Stage 1 & 2（没有任何单元进入过 `start`），仅执行动态卸载与静态 `onDispose`，行为与现版 Layer 1 完全一致。

---

## 5. 真实场景代码示例（对比基准）

以类似 `uni` 的对话代理应用为例：包含 `Db`（纯底层存储）、`Platform`（出站客户端 + 入站消息流）、`MediaReader`（仅需排空）、`Agent`（依赖 `Db`/`Platform`/`MediaReader`，需关准入 + 排空）、`ReminderWorker`（后台轮询）、动态命令插件，以及 SIGTERM 优雅停机。

```ts
import {
  createHost,
  defineDynamicPlugin,
  defineKeyedRegistry,
  defineService,
  defineStaticPlugin,
} from "@escyezi/zero";

// 1. 服务令牌（不需要定义任何 lifecycleService 令牌！）
const dbService = defineService<Db>("core:db");
const platformService = defineService<Platform>("core:platform");
const mediaReaderService = defineService<MediaReader>("core:media-reader");
const agentService = defineService<Agent>("core:agent");
const commands = defineKeyedRegistry<string, Command>("cli:commands");

// 2. 静态插件：直接用 ctx.onLifecycle，零额外 deps
const corePlugin = defineStaticPlugin("core", (boot) => {
  commands.attach(boot);

  // DB：纯底层资源，只用 onDispose（在 Stage 4 最后关闭）
  boot.provide(dbService, {
    create: async (ctx) => {
      const db = await openDb();
      ctx.onDispose(() => db.close());
      return db;
    },
  });

  // Platform：出站客户端在 start 连接、stop 关闭；入站消息在 open 开启、closeAdmission 关闭
  boot.provide(platformService, {
    create: (ctx) => {
      const platform = createPlatform();
      ctx.onLifecycle({
        start: (signal) => platform.connectClients(signal),
        open: (signal) => platform.startIngress(signal),
        closeAdmission: () => platform.stopIngress(),
        stop: (signal) => platform.closeClients(signal),
      });
      return platform;
    },
  });

  // MediaReader：依赖 Platform，无需启动，仅需在 Platform 关闭前排空
  boot.provide(mediaReaderService, {
    deps: { platform: platformService },
    create: (ctx) => {
      const reader = createMediaReader(ctx.deps.platform);
      ctx.onLifecycle({
        stop: (signal) => reader.drain(signal),
      });
      return reader;
    },
  });

  // Agent：依赖 Db / Platform / MediaReader / Commands
  // 拓扑序在三者之后 -> 停机时严格先 Agent.stop()，再 MediaReader.drain()，再 Platform.closeClients()，最后 Db.close()！
  boot.provide(agentService, {
    deps: {
      db: dbService,
      platform: platformService,
      mediaReader: mediaReaderService,
      commands: commands.service,
    },
    create: (ctx) => {
      const agent = createAgent(ctx.deps);
      ctx.onLifecycle({
        closeAdmission: () => agent.stopAdmission(),
        stop: (signal) => agent.drainRooms(signal),
      });
      return agent;
    },
  });

  // 后台轮询 Worker：boot.run 同样拥有原生 onLifecycle
  boot.run("reminder-worker", {
    deps: { agent: agentService },
    execute: (ctx) => {
      const worker = createReminderWorker(ctx.deps.agent);
      ctx.onLifecycle({
        start: (signal) => worker.prewarm(signal),
        open: () => worker.startPolling(),
        closeAdmission: () => worker.stopPolling(),
        stop: (signal) => worker.drain(signal),
      });
    },
  });
});

// 3. 动态插件：同步挂命令，完全不碰异步生命周期
const pingPlugin = defineDynamicPlugin("plugin:ping", (ctx) => {
  commands.register(ctx, "ping", { run: () => "pong" });
});

// 4. 宿主入口：单一 Host、单一状态机、单一 shutdown()
const host = createHost();
await host.boot([corePlugin]);        // phase: created -> booting -> booted
host.mountAll([pingPlugin]);          // 在 booted 态装好初始动态插件
await host.start();                   // phase: booted -> starting -> running
                                      // 顺序: Platform.connect -> Worker.prewarm -> Platform.startIngress -> Worker.startPolling

// 运行期热插拔照常工作
// host.mount(otherPlugin);

// 收到 SIGTERM：只需一个调用！
await host.shutdown({ signal: AbortSignal.timeout(15_000) });
// 自动按 4 段逆序执行：
// Stage 1 (closeAdmission): Worker.stopPolling -> Agent.stopAdmission -> Platform.stopIngress
// Stage 2 (stop):           Worker.drain -> Agent.drainRooms -> MediaReader.drain -> Platform.closeClients
// Stage 3 (dynamic):        unmount pingPlugin
// Stage 4 (static dispose): Db.close
```

---

## 6. 优缺点与改造代价评估

### 优点
1. **心智模型最干净（单一真相源）**：只有一个 `Host`、一套状态机、一套拓扑图、一个 `shutdown()`、一套 `inspect()` 与 `onEvent`。
2. **插件零样板**：不需要引入/注入任何 `lifecycleService`，直接 `ctx.onLifecycle(...)`；且从静态类型上彻底杜绝动态插件误注册异步排空钩子。
3. **拓扑排序 100% 精确**：直接挂在 Layer 1 静态规划器产出的 `BootUnit` 上，不存在“靠注册时机碰运气拿顺序”的问题。
4. **轻量用户零强制负担**：不调用 `start()` 仍可直接 `boot → mount → use → shutdown`。

### 缺点与代价
1. **破坏性改动 Layer 0 / Layer 1 契约**：
   - `HostPhase` 由 5 态增至 7 态（`boot()` 成功后是 `"booted"` 而非 `"running"`），现有依赖 `host.phase() === "running"` 的测试与代码全部需要更新；
   - `BootContext`、`Host`、`ZeroError`、`HostSnapshot`、`HostEvent` 均有扩展。
2. **核心验证体系同步升级成本高**：
   - `test/layer1/` 全部 12 个测试文件（含阶段矩阵）、以及 `test/verification/` 下的状态机模型测试（`oracle.ts` / `runner.ts`）、异步交错测试、GC 测试都需要扩展覆盖 `booted` / `starting` / 4 段停机与启动中断路径。
3. **微内核职责变重**：
   - Layer 1 不再是“纯装配 + 销毁”的极薄插件引擎，而是内置了“准入（admission）/ 排空（drain）”这套偏向常驻服务/应用进程的领域语义。
   - 如果未来某类宿主不需要 4 阶段（或需要不同语义的启动阶段），内核本身已把这 4 个钩子名写死在 Layer 0 契约里。
