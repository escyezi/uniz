# 应用生命周期设计方案 B：Layer 2 基于 `Host` 封装统一应用运行时（`src/layer2/app/`）

状态：方案对比草案（与 [方案 A](./lifecycle-option-a-host.md) 并列对比，尚未定稿）  
日期：2026-12-18  
涉及层级：`packages/zero/src/layer2/app/`（**Layer 0 与 Layer 1 零改动**）

---

## 1. 核心理念

**保持 Layer 0 / Layer 1 为极简、稳定、领域无关的微内核**（5 态 `Host` 原封不动），在 Layer 2 利用 Sheriff 已放行的 `layer:2:module -> layer:1` 依赖能力，封装一个**高内聚的通用应用运行时外壳 `Application`**（`createApp`）。

它解决“独立 `Lifecycle` Service 与 `Host` 割裂成双状态机”的关键手法是：**由 `Application` 独占封装内部 `Host` 实例，并将生命周期服务作为内置静态插件自动装配进 `Host`**——

- 对应用入口而言：只面对 **1 个对象（`app`）**、**1 套统一状态机**、**1 个统一停机入口 `app.stop()`**，绝不可能绕过排空直接触发 `host.shutdown()`；
- 对轻量/纯库场景而言：原有的 `createHost()` 依然干净极简，零侵入、零破坏性变更；
- 对静态插件而言：通过包内导出的标准只读令牌 `appLifecycleService`（无状态 `ServiceDefinition`，多 `App` 实例完全隔离）声明依赖并注册启停钩子。

```text
┌──────────────────────────────────────────────────────────────────────┐
│  Layer 2: Application (createApp)                                    │
│  - 统一状态机: created -> booting -> booted -> starting -> running   │
│               -> stopping -> stopped                                 │
│  - 统一入口:   boot / mount / mountAll / unmount / use / start / stop│
│  - 内置静态插件: 自动提供 appLifecycleService（仅 booting 期允许注册）│
│                                                                      │
│    ┌──────────────────────────────────────────────────────────────┐  │
│    │  Layer 1: Host (私有持有，不对外泄露 shutdown 控制权)          │  │
│    │  created -> booting -> running -> shutting_down -> stopped   │  │
│    └──────────────────────────────────────────────────────────────┘  │
└──────────────────────────────────────────────────────────────────────┘
```

---

## 2. 公开 API 设计（`src/layer2/app/`）

### 2.1 内置无状态生命周期令牌与钩子契约

```ts
import type {
  DisposeScope,
  DynamicPluginDefinition,
  ServiceDefinition,
  StaticPluginDefinition,
} from "../../layer0/index.ts";
import type { HostEvent, HostSnapshot } from "../../layer1/index.ts";

export type AppLifecycleHook = (signal: AbortSignal) => void | Promise<void>;

export interface AppLifecycleParticipant {
  /** 诊断与错误归属名称（非空、无首尾空白）。 */
  readonly name: string;

  /** 启动内部运行态（预热、建出站连接，不开外部流量）；按注册序串行执行。 */
  readonly start?: AppLifecycleHook;

  /** 对外开放准入（HTTP 监听、平台入站、调度器产出）；在全部 `start` 后按注册序串行执行。 */
  readonly open?: AppLifecycleHook;

  /** 关闭新流量与新任务准入；此时出站客户端、动态插件与静态底层资源均存活；按逆序串行执行。 */
  readonly closeAdmission?: AppLifecycleHook;

  /** 排空在途请求并停止运行态与出站连接；在全部 `closeAdmission` 后按逆序串行执行。 */
  readonly stop?: AppLifecycleHook;
}

/**
 * 暴露给静态插件的只读注册接口（绝不暴露 start()/stop() 控制权，防止插件越权停机）。
 */
export interface AppLifecycleRegistrar {
  /**
   * 注册应用级启停参与者。
   * 仅允许在 `app.boot()` 期间（静态插件装配期）调用；`boot()` 完成后立即封口，
   * 从而阻止动态插件注册异步排空钩子，且自动与 `scope.onDispose` 联动支持 boot 回滚清理。
   *
   * @throws {TypeError} 参数或 participant 形状非法时。
   * @throws {ZeroError} `scope` 已撤销时透传 `CONTEXT_REVOKED`。
   * @throws {AppError} 在非 `booting` 阶段调用（如动态插件 `mount` 期间）时抛 `REGISTRATION_CLOSED`。
   */
  register(scope: DisposeScope, participant: AppLifecycleParticipant): void;
}

/**
 * 无状态全局标准 ServiceDefinition 令牌（不持有任何可变状态）。
 * 每个 `createApp()` 实例在内部自动通过私有静态插件为其绑定独立实现，多 App 实例完全隔离。
 */
export const appLifecycleService: ServiceDefinition<AppLifecycleRegistrar> =
  defineService<AppLifecycleRegistrar>("zero:app-lifecycle");
```

### 2.2 `Application` 统一运行时接口

```ts
export type AppPhase =
  | "created"
  | "booting"
  | "booted"
  | "starting"
  | "running"
  | "stopping"
  | "stopped";

export interface AppOptions {
  /** 透传底层 Host 观察回调（可选）。 */
  readonly onHostEvent?: (event: HostEvent) => void;
  readonly onHostEventError?: (error: unknown, event: HostEvent) => void;
  /** 可选的应用生命周期事件回调（与 Layer 1 保持同风格：同步、只读快照、故障隔离）。 */
  readonly onEvent?: (event: AppLifecycleEvent) => void;
  readonly onEventError?: (error: unknown, event: AppLifecycleEvent) => void;
}

export interface AppStartOptions {
  readonly signal?: AbortSignal;
}

export interface AppStopOptions {
  readonly signal?: AbortSignal;
}

export interface AppSnapshot {
  readonly phase: AppPhase;
  readonly host: HostSnapshot;
  readonly participants: readonly AppParticipantSnapshot[];
}

export interface Application {
  phase(): AppPhase;
  inspect(): AppSnapshot;

  /**
   * 启动底层 Host 静态装配（自动前置内置 `appLifecycleService` 静态插件），
   * 完成后封口生命周期注册表，进入 `"booted"`。
   * 失败时自动回滚并进入 `"stopped"`。
   */
  boot(staticPlugins: readonly StaticPluginDefinition[]): Promise<void>;

  /** 在 `"booted"` 或 `"running"` 阶段同步热插拔动态插件（代理至内部 Host）。 */
  mount(plugin: DynamicPluginDefinition): void;
  mountAll(plugins: readonly DynamicPluginDefinition[]): void;
  unmount(plugin: DynamicPluginDefinition): boolean;
  mountedPlugins(): readonly DynamicPluginDefinition[];

  /** 在 `"booted"` / `"starting"` / `"running"` 阶段读取冻结静态服务表。 */
  use<T>(service: ServiceDefinition<T>): T;
  tryUse<T>(service: ServiceDefinition<T>): T | undefined;

  /**
   * 仅允许在 `"booted"` 阶段调用。
   * 按注册序依次执行 `start` -> `open`，完成后进入 `"running"`。
   * 失败时自动逆序执行已进入参与者的 `closeAdmission -> stop`，并紧接着调用内部 `host.shutdown()`，
   * 最终转入 `"stopped"` 并抛出原始失败原因。
   */
  start(options?: AppStartOptions): Promise<void>;

  /**
   * 统一停机入口（幂等，并发调用共享在途 Promise）：
   * - `created`：直接关闭内部 Host 并转 `"stopped"`；
   * - `booted`：跳过排空，直接执行内部 `host.shutdown()` 并转 `"stopped"`；
   * - `starting`：中止启动 `signal`，待当前在途钩子结算后，执行已进入参与者的 `closeAdmission -> stop` 再执行 `host.shutdown()`；
   * - `running`：执行完整 `closeAdmission` -> `stop` -> 内部 `host.shutdown()`（动态卸载 + 静态 `onDispose`）；
   * - `stopping`：复用同一次在途 Promise；
   * - `stopped`：幂等 resolve。
   */
  stop(options?: AppStopOptions): Promise<void>;
}

export function createApp(options?: AppOptions): Application;
```

### 2.3 错误模型（`src/layer2/app/errors.ts`）

遵守 Layer 2 边界（不污染 Layer 1 `ZeroErrorCode`），提供自包含的 `AppError`：
- `AppErrorCode`：
  - `"INVALID_PHASE"`：在不允许的 `AppPhase` 调用方法；
  - `"REGISTRATION_CLOSED"`：在 `booting` 之外（如动态插件 `mount` 中）调用 `appLifecycleService.register`；
  - `"START_ABORTED"`：`start()` 在途时被 `stop()` 中断；
  - `"STOP_FAILED"`：`stop()` 期间 `closeAdmission` / `stop` / `host.shutdown()` 存在一或多个失败（best-effort 全部执行完后统一聚合 `failures`，其中 `host.shutdown()` 的 `ZeroError("DISPOSE_FAILED")` 也可原样归入或按 stage 展开）；
  - `"ROLLBACK_FAILED"`：`start()` 失败且后续排空 / `host.shutdown()` 回滚也失败（`cause` 保留主启动错误，`failures` 携带全部回滚错误）。

---

## 3. 状态机与方法可用性矩阵

```mermaid
stateDiagram-v2
    [*] --> created
    created --> booting : boot()
    created --> stopped : stop()
    booting --> booted : 内部 host.boot() 成功，封口 lifecycle 注册
    booting --> stopped : 内部 host.boot() 失败（已回滚）
    booted --> starting : start()
    booted --> stopping : stop()（直接 host.shutdown）
    starting --> running : start 与 open 全部完成
    starting --> stopping : stop() 中断启动 / 启动失败转入排空与 shutdown
    running --> stopping : stop()（closeAdmission -> stop -> host.shutdown）
    stopping --> stopped : 排空与 host.shutdown 全部完成
    stopped --> [*]
```

> **一个值得注意的细微差异（对比方案 A）**：
> 在 `booted` 阶段，内部 `Host` 已经处于 `host.phase() === "running"`，而对外 `app.phase()` 是 `"booted"`；在 `stopping` 的前两段（`closeAdmission` 与 `stop`），内部 `Host` 依然是 `"running"`（因此动态插件和静态资源完全存活），直到前两段排空完成，`app` 才调用 `host.shutdown()` 让内部 `Host` 进入 `"shutting_down"` → `"stopped"`。
> 只要外部只通过 `app` 交互，调用方看到的就是完全一致的单一应用状态机。

### 各阶段方法可用性

| 方法 \ `app.phase()` | `created` | `booting` | `booted` | `starting` | `running` | `stopping` | `stopped` |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `phase()` / `inspect()` / `mountedPlugins()` | 允许 | 允许 | 允许 | 允许 | 允许 | 允许 | 允许 |
| `boot()` | 执行 | 拒 `INVALID_PHASE` | 拒 `INVALID_PHASE` | 拒 `INVALID_PHASE` | 拒 `INVALID_PHASE` | 拒 `INVALID_PHASE` | 拒 `INVALID_PHASE` |
| `start()` | 拒 `INVALID_PHASE` | 拒 `INVALID_PHASE` | **执行** | 拒 `INVALID_PHASE` | 拒 `INVALID_PHASE` | 拒 `INVALID_PHASE` | 拒 `INVALID_PHASE` |
| `mount` / `mountAll` / `unmount` | 抛 `INVALID_PHASE` | 抛 `INVALID_PHASE` | **允许** | 抛 `INVALID_PHASE` | **允许** | 抛 `INVALID_PHASE` | 抛 `INVALID_PHASE` |
| `use` / `tryUse` | 抛 `INVALID_PHASE` | 抛 `INVALID_PHASE` | **允许** | **允许** | **允许** | 抛 `INVALID_PHASE` | 抛 `INVALID_PHASE` |
| `stop()` | 转 `stopped` | 拒 `INVALID_PHASE` | **直接 shutdown** | **中止启动 + 排空 + shutdown** | **排空 + shutdown** | 复用在途 Promise | 幂等 resolve |

---

## 4. 关键边界语义（核心细节）

### 4.1 注册顺序如何与静态拓扑序对齐？
- `createApp()` 在 `app.boot(staticPlugins)` 时，自动在列表最前面拼接一个内部静态插件（ID 如 `"zero:app-lifecycle"`，提供 `appLifecycleService`；若用户传入的静态插件里恰好冲突了同 ID 或重复提供 `appLifecycleService`，由 Layer 1 原生 `DUPLICATE_PLUGIN` / `DUPLICATE_SERVICE` 报错拒绝）。
- 因为 Layer 1 静态执行引擎严格按依赖图**拓扑序串行**执行每个 `create` / `execute`：
  - 凡是在 `boot.provide` 中声明 `deps: { lifecycle: appLifecycleService, ...otherDeps }` 的服务，必然在其所有上游 `otherDeps` 创建并注册完 lifecycle 之后才执行，因此**注册序天然等价于静态依赖拓扑序**。
- **与方案 A 的唯一排序边界差异**：
  - 如果某静态插件 A 在 `provide(svcA)` 时没注册 lifecycle，而是在另一个独立 `boot.run` 中延迟注册，它的排空顺序取决于该 `boot.run` 的拓扑位置（其实方案 A 里 `boot.run` 本身也是独立图节点，行为一致）；
  - 真正不同的点在于：若某静态插件依赖了 `svcA` 但未声明 `lifecycle` 依赖，自然无需注册；若需注册，必须显式在 `deps` 中加上 `lifecycle: appLifecycleService`。

### 4.2 防止动态插件误注册异步排空
- `appLifecycleService.register(scope, participant)` 内部检查一个 `registrationOpen` 开关：仅在 `app.boot()` 执行期间为 `true`，`host.boot()` 返回瞬间立即置 `false`；
- 即使动态插件在 `mount(ctx)` 中调用 `ctx.use(appLifecycleService)` 拿到了引用，调用 `register(...)` 也会立刻抛出 `AppError("REGISTRATION_CLOSED")`；
- 同时 `register(...)` 依然绑定 `scope.onDispose(...)`，保证 `boot` 中途失败回滚时已登记条目会被自动清理。

### 4.3 内部 `Host` 隔离与防重入
- 内部 `host` 实例不对外直接暴露（或仅通过 `app.inspect().host` 暴露纯数据冻结快照），杜绝调用方误调 `host.shutdown()` 绕过排空；
- 动态插件同步回调期间若重入 `app.mount()` / `app.stop()`，内部 `host` 抛出的 `REENTRANT_OPERATION` 或 `app` 自身守卫会同步拦截；
- `app.stop()` 同样支持 `starting` 期间中断启动（行为与方案 A 第 4.2 节完全一致），并保证无论排空是否出错，最终都会 best-effort 执行 `host.shutdown()`，绝不遗留未卸载插件或未关闭 DB。

### 4.4 可选扩展：是否同时导出底层 `createLifecycle()`？
- 方案 B 内部实现天然包含一个纯内存状态机（管理 `participants`、`start`/`open`/`closeAdmission`/`stop` 调度、中断与错误聚合）。
- 讨论点：只公开 `createApp` + `appLifecycleService`（聚焦单一推荐用法），还是把纯内存 `createLifecycle` 一并导出供脱离 `Host` 的子系统复用？建议默认先只公开 `createApp` + `appLifecycleService` + `AppError`，保持公开表面最小，有真实需求再开放底层工厂。

---

## 5. 真实场景代码示例（与方案 A 完全同一应用）

```ts
import {
  appLifecycleService,
  createApp,
  defineDynamicPlugin,
  defineKeyedRegistry,
  defineService,
  defineStaticPlugin,
} from "@escyezi/zero";

// 1. 服务令牌（内置 appLifecycleService 直接从 @escyezi/zero 导入）
const dbService = defineService<Db>("core:db");
const platformService = defineService<Platform>("core:platform");
const mediaReaderService = defineService<MediaReader>("core:media-reader");
const agentService = defineService<Agent>("core:agent");
const commands = defineKeyedRegistry<string, Command>("cli:commands");

// 2. 静态插件：需要开闸/排空的服务在 deps 中声明 lifecycle: appLifecycleService
const corePlugin = defineStaticPlugin("core", (boot) => {
  commands.attach(boot);

  // DB：纯底层资源，只用 onDispose（无需依赖 appLifecycleService）
  boot.provide(dbService, {
    create: async (ctx) => {
      const db = await openDb();
      ctx.onDispose(() => db.close());
      return db;
    },
  });

  // Platform：连接客户端 + 开入站
  boot.provide(platformService, {
    deps: { lifecycle: appLifecycleService },
    create: (ctx) => {
      const platform = createPlatform();
      ctx.deps.lifecycle.register(ctx, {
        name: "platform",
        start: (signal) => platform.connectClients(signal),
        open: (signal) => platform.startIngress(signal),
        closeAdmission: () => platform.stopIngress(),
        stop: (signal) => platform.closeClients(signal),
      });
      return platform;
    },
  });

  // MediaReader：依赖 Platform，仅注册 stop 排空
  boot.provide(mediaReaderService, {
    deps: { platform: platformService, lifecycle: appLifecycleService },
    create: (ctx) => {
      const reader = createMediaReader(ctx.deps.platform);
      ctx.deps.lifecycle.register(ctx, {
        name: "media-reader",
        stop: (signal) => reader.drain(signal),
      });
      return reader;
    },
  });

  // Agent：依赖 Db / Platform / MediaReader / Commands / Lifecycle
  // 静态拓扑执行序决定其注册在三者之后 -> 停机时自然严格逆序排空
  boot.provide(agentService, {
    deps: {
      db: dbService,
      platform: platformService,
      mediaReader: mediaReaderService,
      commands: commands.service,
      lifecycle: appLifecycleService,
    },
    create: (ctx) => {
      const agent = createAgent(ctx.deps);
      ctx.deps.lifecycle.register(ctx, {
        name: "agent",
        closeAdmission: () => agent.stopAdmission(),
        stop: (signal) => agent.drainRooms(signal),
      });
      return agent;
    },
  });

  // 后台轮询 Worker
  boot.run("reminder-worker", {
    deps: { agent: agentService, lifecycle: appLifecycleService },
    execute: (ctx) => {
      const worker = createReminderWorker(ctx.deps.agent);
      ctx.deps.lifecycle.register(ctx, {
        name: "reminder-worker",
        start: (signal) => worker.prewarm(signal),
        open: () => worker.startPolling(),
        closeAdmission: () => worker.stopPolling(),
        stop: (signal) => worker.drain(signal),
      });
    },
  });
});

// 3. 动态插件：完全不变
const pingPlugin = defineDynamicPlugin("plugin:ping", (ctx) => {
  commands.register(ctx, "ping", { run: () => "pong" });
});

// 4. 应用入口：同样是单一对象、单一状态机、单一 stop()
const app = createApp();
await app.boot([corePlugin]);         // phase: created -> booting -> booted
app.mountAll([pingPlugin]);           // 在 booted 态装好初始动态插件
await app.start();                    // phase: booted -> starting -> running

// 运行期热插拔照常工作
// app.mount(otherPlugin);

// 收到 SIGTERM：同样只需一个调用！
await app.stop({ signal: AbortSignal.timeout(15_000) });
// 自动按顺序执行：
// 1. closeAdmission: reminder-worker -> agent -> platform
// 2. stop:           reminder-worker -> agent -> media-reader -> platform
// 3. host.shutdown(): unmount pingPlugin -> Db.close
```

---

## 6. 优缺点与改造代价评估

### 优点
1. **Layer 0 / Layer 1 零侵入、零破坏**：
   - 现有 `Host` 5 态模型、全部 Layer 1 单元测试及 5 套验证套件（状态机、图属性、异步交错、GC 等）纹丝不动；
   - 保持 `@escyezi/zero` 清晰的微内核分层：底层 `createHost()` 给轻量/库级宿主用，上层 `createApp()` 给完整应用进程用。
2. **同样具备单一状态机与单一停机入口**：
   - 彻底消除了“独立 `Lifecycle` Service 与 `Host` 割裂、容易漏调顺序”的痛点；
   - `app.stop()` 保证 4 段完整收口，`app.start()` 失败自动连带 `host.shutdown()` 清理。
3. **未来演进弹性更大**：
   - `App` 外壳天然处于 Layer 2，后续如果真要演进（比如集成应用级 `signal`、可选的 `supervisor`、或者支持自定义 `launch()` 语法糖），不会反向污染 Layer 0 / Layer 1 内核契约；
   - 即使未来觉得不合适，重构或废弃一个 Layer 2 子模块的成本远低于修改 Layer 0 核心契约。

### 缺点与代价
1. **插件侧多一行显式依赖**：
   - 每个需要开闸/排空的静态单元都必须在 `deps` 里多写 `lifecycle: appLifecycleService`，并手工传入 `name`（方案 A 里直接复用 `BootUnit` 自带的 `pluginId` + `serviceId`/`runName`）。
2. **包根多出一对并行入口概念（`createHost` vs `createApp`）**：
   - 使用者初次上手需要理解什么时候用 `createHost`、什么时候用 `createApp`（虽然概念上容易解释：`Host` 是底层插件容器，`App` 是带开闸/排空的完整应用运行时）。
3. **错误与事件体系分两层**：
   - `App` 有自己的 `AppError` 和 `AppLifecycleEvent`，底层 `Host` 仍有 `ZeroError` 和 `HostEvent`；停机时若排空和 `host.shutdown()` 同时失败，需要在 `AppError("STOP_FAILED")` 中桥接整合底层 `DisposeFailure`。
4. **内部插件 ID 占名**：
   - `createApp()` 自动注入内置静态插件（如 `"zero:app-lifecycle"`），在 `app.inspect().host` 的 `staticPlugins` / `services` 快照中会多出 1 个系统内置节点（不过清晰透明，也算可观测）。
