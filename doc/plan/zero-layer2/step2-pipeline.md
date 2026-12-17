# Step 2 详细计划：`src/layer2/pipeline/` 无隐藏缓冲直通串联管道

所属总体计划：[README.md](./README.md)  
状态：已完成（方案 A 收口：无 `PipelineOptions` / `label`，已通过全套门禁与 100% 覆盖率验收）  
日期：2026-12-18  
目标目录：`packages/zero/src/layer2/pipeline/`  
目标测试：`packages/zero/test/layer2/pipeline_test.ts`

---

## 1. 目标与边界

本步在 Step 1（`ScopedList` + `Versioned`）之上落地 **Layer 2 直通串联管道**，承载 `@escyezi/zero` 纵横分离模型中的**纵向数据流转与调用拦截**：

- **无隐藏缓冲直通洋葱链**：按注册顺序串联执行中间件，支持改写入参、短路返回、回程包裹输出、原生透传 `AbortSignal` / 流式句柄（如 `AsyncIterable`）与异常栈；
- **动态热插拔安全**：底层直接复用 `ScopedList` 的版本缓存冻结快照，每次 `execute()` 捕获当次快照；动态插件卸载时同步摘除节点、不撕裂在途请求；
- **单令牌无状态蓝图**：`definePipeline` 仅生成无状态蓝图与唯一 `ServiceDefinition`（`pipeline.service`），多 `Host` 完全隔离；静态贡献方走 Layer 0 原生 `boot.run` / `boot.provide` + `deps`，动态贡献方提供 `MountContext` 一行挂载。

### 核心设计决策（已确认）

1. **纯异步执行模型**：
   - `execute(input, terminal): Promise<O>` 始终返回 `Promise<O>`；中间件与 `terminal` 允许同步返回 `O` 或异步返回 `Promise<O>`；
   - 所有执行期错误（包括非法 `terminal` 导致的 `TypeError`、重复/过期 `next()` 导致的 `PipelineError`、中间件或 `terminal` 同步 `throw` 或异步 reject）均统一收敛为 rejected `Promise`，消除同步/异步双通道抛错（Zalgo）隐患。
2. **`next()` 严格至多调用一次，且节点已结算后禁止迟到调用**：
   - 同一层中间件重复调用 `next()`（无论同步重调还是 `await` 后重调）拒绝为 `PipelineError("DUPLICATE_NEXT_CALL")`；
   - 若中间件未调用 `next()` 即短路返回或抛错，一旦该层结算（同步抛错后立即生效；正常返回或异步 reject 在其结算微任务后生效，严格早于外层 `await next()` 与调用方 `await execute()` 恢复，及后续所有宏任务/事件回调），被泄漏闭包迟到触发的 `next()` 拒绝为 `PipelineError("STALE_NEXT_CALL")`，防止在管道结束后意外触发下游节点与 `terminal`；
   - 若确实需要“安全边界内的重试”，由具体业务在安全边界内显式组织，不放开全局隐式重复调用 `next()`。
3. **显式传参 `next(input)`**：
   - 中间件签名为 `(input: I, next: (input: I) => Promise<O>) => O | Promise<O>`；
   - 不做 `next(input?)` 可选省略魔法，避免当 `I` 包含 `undefined` 时出现歧义。
4. **方案 A（始终调用期传入 `terminal`）+ `passthrough` 透传辅助函数**：
   - `Pipeline<I, O = I>` 仅保留单一执行入口 `execute(input, terminal)`，零重载、零构造期默认末端认知分裂，也天然匹配 `definePipeline` 顶层无状态蓝图（真实核心动作往往依赖 Host 内其他 Service，只能在调用点传入）；
   - 提供极轻透传辅助函数 `passthrough<T>(value: T): T`，用于同类型加工管道（`Pipeline<Draft>`）或兼容透传管道（`Pipeline<Event, Event | null>`）：`await replyPipe.execute(draft, passthrough)`；若误传给 `I` 不可赋给 `O` 的管道（如 `Pipeline<ToolReq, ToolRes>`），TypeScript 在编译期直接报错；
   - 泛型默认 `O = I`，定义加工管道时直接写 `createPipeline<ReplyDraft>()` / `definePipeline<ReplyDraft>("...")` 即可。
5. **同契约动态链与跨阶段编排分工**：
   - 单条 `Pipeline<I, O>` 内所有节点共享统一 `(I, next) => O | Promise<O>` 契约，以保证任意插件热卸载后剩余链条依然类型封闭、自动透传；
   - 跨阶段变类型流转（`A -> B -> C -> D`）由宿主用普通 `async/await` 显式编排，单阶段内或核心调用边界上按需挂接 `Pipeline<I, O>`。
6. **方法命名避免与 `ctx.use()` / `registry.use(ctx)` 冲突**：
   - `Pipeline` 实例挂载节点命名为 `add(scope, middleware)`（与底层 `ScopedList.add` 一致）；
   - `PipelineDefinition` 延续 Step 1 全部声明式注册表约定：`attach(boot)` 挂载服务、`add(ctx, middleware)` 动态一行挂载、`use(ctx)` 解析服务实例（等价 `ctx.use(pipeline.service)`）。
7. **暂不内置的策略能力**：
   - 不内置优先级权重（`order` / `before` / `after` / `prepend`）、条件过滤开关或自动重试策略；
   - 不对外暴露原始中间件函数数组（避免调用方绕过 `next()` 守卫直接调用节点），仅暴露 `size` 与 `version`（结构化满足 `Versioned`，可直接接入 `createDerived`）。

---

## 2. 典型使用体感

```ts
// 1. 声明无状态管道蓝图（service.ts，多 Host 完全隔离）
export const replyPreparePipeline = definePipeline<ReplyDraft>(
  "uni:reply-prepare",
);
export const toolInvokePipeline = definePipeline<ToolCallRequest, ToolResult>(
  "uni:tool-invoke",
);

// 2. 静态装配与业务消费
export default defineStaticPlugin("core-pipelines", (boot) => {
  replyPreparePipeline.attach(boot);
  toolInvokePipeline.attach(boot);

  boot.provide(replyService, {
    deps: { preparePipe: replyPreparePipeline.service },
    create: ({ deps: { preparePipe } }) => ({
      // 同类型直通加工：配合 passthrough 透传，卸载全部插件后原样返回 draft
      prepare(draft: ReplyDraft) {
        return preparePipe.execute(draft, passthrough);
      },
    }),
  });

  boot.provide(toolRuntimeService, {
    deps: { invokePipe: toolInvokePipeline.service, tools: toolRegistry.service },
    create: ({ deps: { invokePipe, tools } }) => ({
      // 异类型调用拦截：调用期传入真实 terminal（按可能被中间件改写后的 nextReq.name 懒查找，
      // 且工具缺失异常同样经过管道审计/日志中间件）
      invoke(req: ToolCallRequest) {
        return invokePipe.execute(req, (nextReq) => {
          const tool = tools.require(nextReq.name);
          return tool.execute(nextReq.args, nextReq.context);
        });
      },
    }),
  });

  // 静态插件贡献中间件：原生 boot.run + deps，零魔法
  boot.run("register-builtin-audit", {
    deps: { invokePipe: toolInvokePipeline.service },
    execute: (ctx) => {
      ctx.deps.invokePipe.add(ctx, async (req, next) => {
        const startedAt = Date.now();
        try {
          return await next(req);
        } finally {
          recordLatency(req.name, Date.now() - startedAt);
        }
      });
    },
  });
});

// 3. 动态插件热插拔节点：一行挂载，卸载自动摘除
export default defineDynamicPlugin("markdown-render", (ctx) => {
  replyPreparePipeline.add(ctx, async (draft, next) => {
    const prepared = await next(draft);
    return renderMarkdownBlocks(prepared);
  });
});
```

> **静态启动读时机约定**：与 Step 1 声明式注册表一致，在 Layer 1 拓扑图中，静态 `boot.run` 贡献方不会形成指向业务 Service `boot.provide` 的上游依赖边；因此消费声明式管道的静态 Service 应在启动完成后的运行期方法内调用 `pipeline.execute(...)`，不要在 `create()` 期间急切执行并假设同级 `boot.run` 中间件已全部注册就位。

---

## 3. 目录与文件划分

遵守 Sheriff 门禁（`layer:2:module` 仅可导入 `../../layer0/index.ts`、`../../layer1/index.ts` 以及同层其他子模块门面 `../scoped/index.ts`，严禁深导私有文件）：

```text
packages/zero/src/layer2/pipeline/
├── errors.ts       # PipelineError、PipelineErrorCode、PipelineErrorOptions 及内部工厂
├── pipeline.ts     # passthrough、createPipeline、Pipeline / PipelineView / PipelineMiddleware / ...
├── definition.ts   # definePipeline、PipelineDefinition
└── index.ts        # pipeline 子模块唯一公开门面
```

内部依赖方向（严格单向无环）：
- `pipeline/errors.ts`：零内部依赖
- `pipeline/pipeline.ts` → `../../layer0/index.ts`（仅 `import type { DisposeScope }`）、`../scoped/index.ts`（`createScopedList` / `type ScopedEntry`）、`./errors.ts`
- `pipeline/definition.ts` → `../../layer0/index.ts`（`defineService` 及上下文类型）、`./pipeline.ts`
- `pipeline/index.ts` → 汇总重导出上述公开类型与值
- `packages/zero/src/layer2/index.ts` → 新增 `export * from "./pipeline/index.ts";`

### 配套架构门禁补强（承接 [step1-scoped-review3.md](./step1-scoped-review3.md) 第 4 节）

[sheriff.config.ts](../../../packages/zero/sheriff.config.ts#L19) 中 `"layer:2:module": ["layer:0", "layer:1", "layer:2:module"]` 守护子模块间的门面封装，但不拦截两个 `layer:2:module` 之间的循环导入。本步同步补强 `packages/zero/package.json` 的 `lint` 脚本：

```json
"lint": "bun run check && bun run arch && oxlint --import-plugin -D import/no-cycle --deny-warnings ."
```

由 Sheriff 守护“分层方向 + 仅导门面”，由 `oxlint` 的 `import/no-cycle` 守护“包内运行时值依赖图（含 Layer 2 子模块间及子模块内部的值导入与 `export *` 重导出）严格无环”，且后续新增 Layer 2 子模块无需重复维护单模块标签规则。（注：`import/no-cycle` 默认 `ignoreTypes: true`，不拦截无 ESM 运行时环风险的纯 `import type` 引用。）

---

## 4. 核心语义与不变量

### 4.1 注册纪律与 `ScopedList` 复用（`pipeline.ts`）
`pipeline.add(scope, middleware)` 的执行顺序固定为：
1. 先校验 `typeof middleware === "function"`（否则抛 `TypeError`，绝不接触 `scope` 与 `scope.onDispose`）；
2. 直接委托给内部 `list.add(scope, middleware)`（不 catch/重包 `TypeError`，避免误伤自定义 `scope.onDispose` 抛出的 `TypeError`）：
   - 完整复用 `ScopedList` 的**单次读取 `scope.id` / `scope.onDispose`**、**三步安全注册**、**内联 `onDispose` 竞态防污染**、**条目引用 O(1) 精准摘除**、**存活 `DisposeScope` 防泄漏**与 **`ZeroError("CONTEXT_REVOKED")` 透传**；
   - 在遵循 Sheriff 门面封装边界的前提下，不在 `pipeline.add` 中重复读取 `scope` 属性，保证 `scope` 字段严格单次读取。

### 4.2 执行期快照、洋葱分发与防泄漏设计
`execute` 与内部 `dispatch` 均采用**普通函数显式返回 `Promise<O>`**（不标 `async`），通过 5 处显式 `Promise.reject(...)` 出口（`execute` 非法 `terminal`、`invokeTerminal` catch、`next` duplicate、`next` stale、`dispatch` catch）保证 100% 纯异步异常契约，同时在空管道与热路径上避免额外 Promise 分配、额外微任务跳数与多余异步栈帧。

每次调用 `pipeline.execute(input, terminal)`：
1. **先校验 `terminal`**：若 `typeof terminal !== "function"`，在读取快照和执行任何中间件之前直接返回 `Promise.reject(new TypeError("Pipeline.execute(): terminal must be a function."))`（即使首层中间件本会短路，非法 `terminal` 也必须立即失败）；
2. **捕获只读快照**：调用 `const entries = list.entries()`（复用 `ScopedList` 版本缓存的冻结 `readonly ScopedEntry<PipelineMiddleware<I, O>>[]`，零拷贝且同时持有每个节点的 `owner` 用于故障归因）；
3. **逐层分发 `dispatch(entries, index, currentInput, terminal)`**：
   - 到达末端（`index === entries.length`，含空管道 `entries.length === 0`）时通过 `invokeTerminal` 直接 `try { return Promise.resolve(terminal(currentInput)) as Promise<O>; } catch (error) { return Promise.reject(error); }`（若 `terminal` 已返回原生 `Promise`，`Promise.resolve` 原样透传该实例，零多余包装）；
   - 中间件层先提取 `const entry = entries[index]!`、`const handler = entry.value`、`const owner = entry.owner`，以独立函数调用 `handler(currentInput, next)`（确保严格模式下 `this === undefined`，绝不向中间件泄漏内部 `ScopedEntry` 对象作为 `this`）；
   - 每层维护独立状态 `nextCalled = false`、`stepSettled = false` 及可清空的续体引用 `activeEntries` / `activeTerminal`（`releaseContinuation()` 负责将两者置 `undefined`；**任何闭包均不直接捕获外层参数 `entries` / `terminal` / `entry` / `handler` / `currentInput` / `rawResult`**，防止 V8/JSC 共享词法环境在 `next` 闭包泄漏时连带滞留对象）；
   - `next(nextInput)` 被调用时：
     1. 若 `nextCalled === true`，返回 `Promise.reject(createDuplicateNextCallError(index, owner))`；
     2. 若 `stepSettled === true`，返回 `Promise.reject(createStaleNextCallError(index, owner))`；
     3. 置 `nextCalled = true`，取出局部 `nextEntries` / `nextTerminal` 并立即调用 `releaseContinuation()` 释放闭包引用，随后返回 `dispatch(nextEntries, index + 1, nextInput, nextTerminal)`；
   - 调用 `handler(currentInput, next)` 并在**同一个 `try / catch`** 内完成返回值规范化与结算挂接（防止返回值是带有抛错 `constructor` getter 或被篡改自有 `.then` 的宿主异常 `Promise` 时同步抛错破坏纯异步契约，或跳过 `stepSettled` 与续体释放）：
     - 若返回时 `nextCalled === true`（热路径：绝大多数中间件在首个 `await` 之前已调用 `next`）：在 `try` 内直接返回 `Promise.resolve(rawResult)`，零额外结算包装（若之后再调用 `next`，必命中 `nextCalled === true`，且续体引用已在调用 `next` 时释放）；
     - 若返回时 `nextCalled === false`（短路或先做异步工作再决定是否调 `next`）：在 `try` 内通过 `Promise.prototype.then.call(Promise.resolve(rawResult), onFulfilled, onRejected)` 规范结果并挂接结算钩子（使用 `Promise.prototype.then.call` 避免被篡改自有 `.then` 的原生 `Promise` 绕过结算回调，同时保留合法 `Promise` 子类与标准 ES 单次读取 `.then` 的自定义 thenable 同化语义），在 `onFulfilled` / `onRejected` 中置 `stepSettled = true` 并调用 `releaseContinuation()` 后原样返回结果或重抛异常；
       - *微任务结算边界说明*：JS 规范中 `Promise.resolve(obj)` 必然读取一次 `obj.then`，若为普通对象提前手检 `.then` 会导致双重读取；因此 `nextCalled === false` 统一走上述路径以保持单次读取 `.then` 与同步/异步返回语义对称。同步短路返回在结算微任务之前（例如在 `await execute()` 前同步触发泄漏的 `next()`，或短路前通过 `queueMicrotask(() => next())` 排队）尚未置位 `stepSettled`，其生效时机严格早于外层 `await next()`、调用方 `await execute()` 恢复及后续所有宏任务/事件回调。
     - 若 `try` 块内任一步骤同步抛错（含 `handler` 同步抛错或规范化异常 `Promise` 同步抛错）：立即置 `stepSettled = true` 并调用 `releaseContinuation()`，返回 `Promise.reject(error)`；
     - `rawResult` 仅作为 `try` 块内局部变量且不被任何闭包捕获，确保 `next` 泄漏时不会连带滞留返回值。
4. **值、异常、并发、重入与解构约定**：
   - **`undefined` 为合法数据值**：与 `ScopedList` 拒绝 `undefined` 注册值不同，`Pipeline` 允许 `input` 与 `output` 为 `undefined`（原生支持 `Pipeline<void, void>`、`Pipeline<Event, Result | undefined>`）；
   - **原始异常无损透传**：中间件或 `terminal` 抛出/reject 的任意值（含字符串、`null`、`undefined` 等非 `Error` 值）均原样透传，不做二次包裹；
   - **并发与重入**：多次并发 `execute()` 与中间件内递归调用同一 `pipeline.execute(...)` 均拥有独立快照与逐层状态，互不干扰；
   - **解构安全**：`Pipeline` 的 `add` / `execute` 及 `PipelineDefinition` 的 `attach` / `add` / `use` 均不依赖方法 `this` 绑定，支持解构后独立调用；
   - **超时 / `Promise.race` 兼容**：`stepSettled` 为**每层独立**而非整条链全局联动：若上游节点合法调用 `next(input)` 后通过 `Promise.race` 提前返回，下游正在运行的节点不会误报 `STALE_NEXT_CALL`（取消由显式 `AbortSignal` 传递处理）。

### 4.3 `version`、`size` 与冻结句柄
- `size` 与 `version` 直接透传底层 `ScopedList` 的实时状态；
- `Pipeline` 与 `PipelineDefinition` 实例均经 `Object.freeze` 冻结；
- `Pipeline` 结构化满足 `Versioned`（`{ readonly version: number }`），可直接作为 `createDerived` 的输入源（例如派生当前管道是否为空或监控变更版本）。

### 4.4 错误模型（`errors.ts`）
```ts
export type PipelineErrorCode = "DUPLICATE_NEXT_CALL" | "STALE_NEXT_CALL";

export interface PipelineErrorOptions {
  readonly middlewareIndex?: number;
  readonly owner?: string;
}

export class PipelineError<
  C extends PipelineErrorCode = PipelineErrorCode,
> extends Error {
  readonly code: C;
  declare readonly middlewareIndex?: number;
  declare readonly owner?: string;

  constructor(code: C, message: string, options?: PipelineErrorOptions);

  /** 类型收窄辅助，对齐 Layer 1 `ZeroError.is()` 与 Step 1 `ScopedError.is()` 风格。 */
  is<K extends PipelineErrorCode>(code: K): this is PipelineError<K>;
}
```

- 构造器按 Step 1 `R3-03` 约定防御非对象 / `null` / 原始值 `options`，对 `middlewareIndex` / `owner` 严格单次读取并按 `!== undefined` 写入（确保 `middlewareIndex === 0` 正常保留，缺省字段不写入 `undefined` 自有属性，兼容 `--exactOptionalPropertyTypes`）；
- 错误归属约定：
  - 参数非法（非法 `id`/`scope`/`boot`/`ctx`、非函数 `middleware`/`terminal`）→ `TypeError`（同步 API 同步抛出，`execute()` 返回 rejected `Promise`）；
  - `scope` / `boot` / `ctx` 已撤销或服务未挂载 → 透传 Layer 1 `ZeroError`；
  - `next()` 违反至多一次或结算后调用约束 → `PipelineError`；
  - 中间件或 `terminal` 业务异常 → 原样透传（保留原始错误实例与栈，不二次包裹）。

---

## 5. 公开 API 精确设计

### 5.1 核心类型与工厂（`pipeline/pipeline.ts`）

```ts
/** Downstream continuation passed into each middleware. May be invoked at most once. */
export type PipelineNext<I, O = I> = (input: I) => Promise<O>;

/** Terminal action invoked after all registered middlewares have forwarded the input. */
export type PipelineTerminal<I, O = I> = (input: I) => O | Promise<O>;

/** Onion middleware registered in a `Pipeline`. */
export type PipelineMiddleware<I, O = I> = (
  input: I,
  next: PipelineNext<I, O>,
) => O | Promise<O>;

/** Read/execute view over a scoped onion pipeline. Structurally satisfies `Versioned`. */
export interface PipelineView<I, O = I> {
  /**
   * Executes the current middleware snapshot in registration order, forwarding to `terminal`.
   *
   * Rejects with `TypeError` when `terminal` is not a function, with `PipelineError` when a
   * middleware invokes `next` more than once (`DUPLICATE_NEXT_CALL`) or after settling
   * (`STALE_NEXT_CALL`), or with any error thrown by a middleware or `terminal`.
   */
  execute(input: I, terminal: PipelineTerminal<I, O>): Promise<O>;
  readonly size: number;
  readonly version: number;
}

/** In-memory scoped onion pipeline bound to `@escyezi/zero`'s `DisposeScope`. */
export interface Pipeline<I, O = I> extends PipelineView<I, O> {
  /**
   * Appends a middleware bound to `scope`. Automatically detached by entry identity on dispose.
   *
   * @throws {TypeError} When `scope` is invalid or `middleware` is not a function.
   * @throws {ZeroError} With `CONTEXT_REVOKED` when `scope` has been revoked.
   */
  add(scope: DisposeScope, middleware: PipelineMiddleware<I, O>): void;
}

/**
 * Pass-through terminal helper returning its input unchanged.
 * Useful with `Pipeline<T>` or `Pipeline<I, O>` where `I extends O`:
 * `await pipeline.execute(input, passthrough)`.
 */
export function passthrough<T>(value: T): T;

/** Creates an in-memory scoped onion pipeline backed by `ScopedList`. */
export function createPipeline<I, O = I>(): Pipeline<I, O>;
```

### 5.2 声明式单令牌管道蓝图（`pipeline/definition.ts`）

```ts
/**
 * Stateless single-token declarative blueprint for a static pipeline service.
 * Each `Host` that calls `attach(boot)` gets its own isolated `Pipeline` instance.
 */
export interface PipelineDefinition<I, O = I> {
  readonly id: string;
  readonly service: ServiceDefinition<Pipeline<I, O>>;
  /**
   * Registers this pipeline's static service provider inside a static plugin's `register(boot)`.
   *
   * @throws {TypeError} When `boot` is not a valid `BootRegisterContext`.
   * @throws {ZeroError} When `boot` is revoked or the service is already registered.
   */
  attach(boot: BootRegisterContext): void;
  /**
   * Convenience helper for dynamic plugins: resolves the pipeline from `ctx` and appends `middleware`.
   *
   * @throws {TypeError} When `ctx` is invalid or `middleware` is not a function.
   * @throws {ZeroError} When `ctx` is revoked or this pipeline service was not attached.
   */
  add(ctx: MountContext, middleware: PipelineMiddleware<I, O>): void;
  /**
   * Convenience helper for dynamic plugins: resolves this pipeline from `ctx`.
   *
   * @throws {TypeError} When `ctx` is not a valid `MountContext`.
   * @throws {ZeroError} When `ctx` is revoked or this pipeline service was not attached.
   */
  use(ctx: MountContext): Pipeline<I, O>;
}

/**
 * Defines a stateless, single-token static pipeline service backed by `createPipeline`.
 *
 * @throws {TypeError} When `id` is not a non-empty trimmed string.
 */
export function definePipeline<I, O = I>(id: string): PipelineDefinition<I, O>;
```

- `createPipeline()` 与 `definePipeline(id)` 均不接收 `options`（与 `createScopedList()` / `defineListRegistry(id)` 对称，未来如确需配置项可向后兼容追加可选尾参）；
- `attach(boot)`、`add(ctx, middleware)`、`use(ctx)` 严格单次读取 `boot.provide` / `ctx.use` 并用 `.call(...)` 保留 `this` 绑定；其中 `add(ctx, middleware)` 与 Step 1 `ListRegistryDefinition.add` 保持一致：先校验并单次读取 `ctx.use` → 调用 `ctx.use(service)` 解析管道实例（若 `ctx` 已撤销或服务未挂载则透传 `ZeroError`）→ 委托给 `pipeline.add(ctx, middleware)`（`ctx.use`、`ctx.id`、`ctx.onDispose` 均严格单次读取）。

---

## 6. 配套门禁与测试验证计划

### 6.1 导出边界与依赖无环门禁
1. 更新 `packages/zero/package.json` 的 `lint` 脚本，启用 `oxlint --import-plugin -D import/no-cycle --deny-warnings .`；
2. 更新 `packages/zero/test/boundary/zero_dependencies_test.ts` 的 Layer 2 公开运行时导出白名单，新增 **4 个**运行时符号：
   - `PipelineError`
   - `createPipeline`
   - `definePipeline`
   - `passthrough`
   （Layer 2 运行时导出总数由 6 增至 10）；
3. 保持严格 TS 编译选项探针（`--strict --exactOptionalPropertyTypes --noUncheckedIndexedAccess --noPropertyAccessFromIndexSignature --isolatedDeclarations`）0 报错。

### 6.2 单元测试矩阵（`packages/zero/test/layer2/pipeline_test.ts`）

1. **洋葱执行与直通语义**：
   - 空管道直通 `terminal`（同步返回、异步返回、同步 throw、异步 reject 均正确收敛为 `Promise`）；
   - 多节点洋葱顺序验证（`M1 before → M2 before → terminal → M2 after → M1 after`）；
   - 改写入参透传（`next(transformed)`）、回程加工输出、`try / finally` 观测与原始错误实例/非 `Error` 异常值（字符串、`null`、`undefined`）无损透传；
   - 短路拦截（同步返回与异步返回均不执行后续中间件与 `terminal`）；
   - 支持同步中间件、异步中间件、自定义 thenable 返回值（含 `.then` getter 单次读取与 getter 抛错收敛为 rejected `Promise`）、对抗性异常 `Promise` 返回值（`constructor` getter 抛错、自有 `.then` 被篡改或删除 → 绝不同步抛错且仍正确置位 `stepSettled` 并释放续体）、`undefined` / `null` / `0` / `false` / `""` 输入输出值；
   - 严格模式下中间件与 `terminal` 内 `this === undefined`（不泄漏内部 `ScopedEntry`）；
   - `AbortSignal` 与 `AsyncIterable` 流式包裹端到端验证（逐帧流转无隐藏缓冲）；
   - `passthrough` 透传辅助函数与编译期类型契约验证：同类型（`Pipeline<Draft>`）、子类型（`Pipeline<Event, Event | null>`）、`Pipeline<void, void>`（`execute(undefined, passthrough)` 与 `execute(undefined, () => {})`）以及 `definePipeline<Draft>("id")` 默认 `O = I` 均编译通过；异类型（`Pipeline<Req, Res>` 传 `passthrough`）与 `PipelineView<I, O>` 隐藏 `add` 由 `@ts-expect-error` 守护，并验证 `PipelineError.is(...)` 的类型收窄。
2. **`next()` 防重入与防迟到调用（`PipelineError`）**：
   - 同步连续调用两次 `next()`、先 `await next()` 再调 `next()`、先 `await` 后调 `next()` 再重调（含经 `Promise.race` 提前返回后再重调 → 优先命中 `DUPLICATE_NEXT_CALL` 而非 `STALE_NEXT_CALL`）、前层恢复后再调 `next()`、下游短路或抛错后上游再调 `next()`、下游调用上游泄露出来的 `next()` → 均 reject 为 `PipelineError("DUPLICATE_NEXT_CALL")`，且包含准确的 `middlewareIndex`（显式覆盖首层 `middlewareIndex === 0`）、`owner`、`error.is("DUPLICATE_NEXT_CALL")`；
   - 同步抛错后立即迟到调用 `next()`、同步/异步短路或异步 reject 在 `await execute()` / `await next()` 恢复后及后续定时器回调中迟到调用 `next()` → 均 reject 为 `PipelineError("STALE_NEXT_CALL")`，且下游与 `terminal` 绝不执行；
   - 上游合法调用 `next()` 后用 `Promise.race` 提前返回，下游继续调用自己的 `next()` 不误报 `STALE_NEXT_CALL`；
   - `PipelineError` 构造器与诊断元数据测试（无 `options`、`null`、原始值 `options`、字段缺失、一次性 getter 单次读取、`middlewareIndex === 0` 保留、`is()` 类型收窄）。
3. **动态生命周期、并发、快照隔离与 GC**：
   - 同一 `scope` 多次 `add` 相同中间件函数引用 → 独立条目按序执行，卸载时按条目身份精准移除；
   - 在途请求快照隔离：执行途中动态卸载某节点（含中间件自身卸载自己或下游）或追加新节点 → 在途请求按启动快照完整跑完，后续新请求立即生效；
   - 并发多请求同时执行同一管道 → 互不串用入参、结果或 `next()` 状态；
   - 递归重入（中间件内部再次调用同一 `pipeline.execute(...)`）正常工作；
   - `version` 与 `size` 随增删单调变更，且无缝接入 `createDerived(pipeline, ...)`；
   - GC 防泄漏测试（复用 `test/layer2/test_helpers.ts` 的 `WeakRef` 辅助）：
     - 卸载后原中间件闭包释放，存活 `DisposeScope` 不强引用已移除中间件；
     - 泄漏的 `next` 闭包在调用过 `next()`（`nextCalled === true`）以及同步/异步短路或同步/异步抛错结算（`nextCalled === false`）后，不强引用下游已卸载中间件闭包、`terminal` 闭包以及大对象 `input` / `output`。
4. **参数校验、解构调用与单次读取防御**：
   - `definePipeline` 校验非法 `id`；`attach` / `add` / `use` 校验非法 `boot` / `ctx`、单次读取 `boot.provide` / `ctx.use` 并保留 `this` 绑定；
   - `pipeline.add` 拒绝非函数 `middleware` 且不触发 `scope.onDispose`；对一次性 getter `scope` 保持严格单次读取；自定义 `scope.onDispose` 抛出 `TypeError` 原样透传，同步内联触发清理钩子时不入表且 `size` / `version` 不变；
   - `pipeline.execute` 传入非函数 `terminal` 返回 rejected `TypeError`（非同步抛出），且即使首层中间件会短路也不调用任何中间件；
   - 解构调用安全：`const { add, execute } = pipeline` 与 `const { attach, add, use } = pipelineDef` 正常工作；
   - `Pipeline` 与 `PipelineDefinition` 实例均冻结（`Object.isFrozen`）。
5. **与 Layer 1 `Host` 真实集成**：
   - `definePipeline.attach(boot)` 仅注册 1 个静态服务单元（`host.inspect()` 验证）；重复 `attach(boot)` 透传 `ZeroError("DUPLICATE_SERVICE")`；
   - 未 `attach` 时 `definePipeline.add(ctx, mw)` / `.use(ctx)` 透传 `ZeroError("SERVICE_NOT_FOUND")`；
   - 静态 `boot.run`（原生 `deps`）与动态 `mount`（一行 `pipeline.add(ctx, mw)`）共同向管道挂载节点，按装配顺序协同工作；静态 `boot()` 中途失败回滚时，先前 `boot.run` 挂载的中间件全部自动摘除；
   - 动态热替换（`unmount(v1)` → `mount(v2)`）后管道无重启即时切换行为，卸载全部动态插件后经 `passthrough` 自动透传；
   - 动态 `mount` / `mountAll` 中途失败回滚 → 已挂载中间件全量自动摘除；
   - 已撤销 `BootRegisterContext` / `MountContext` 调用 `attach` / `add` / `use` 透传 `ZeroError("CONTEXT_REVOKED")` 且零污染；
   - 两个独立 `Host` 共享同一份 `definePipeline` 蓝图 → 运行期完全隔离；
   - `host.shutdown()` 停机后动态与静态节点全部清理完毕（`size === 0`）。

---

## 7. 实施检查清单

- [x] 在 `packages/zero/package.json` 启用 `oxlint --import-plugin -D import/no-cycle --deny-warnings .`；
- [x] 在 `packages/zero/src/layer2/pipeline/` 实现 `errors.ts`、`pipeline.ts`、`definition.ts`、`index.ts`；
- [x] 在 `packages/zero/src/layer2/index.ts` 重导出 `./pipeline/index.ts`，并同步更新 `packages/zero/src/layer2/README.md`（含 `pipeline` 契约说明与静态启动读时机约定）；
- [x] 更新 `packages/zero/test/boundary/zero_dependencies_test.ts` 的 Layer 2 公开运行时导出白名单；
- [x] 编写 `packages/zero/test/layer2/pipeline_test.ts` 覆盖第 6.2 节全部行为、边界、GC 与编译期类型用例（Layer 2 全 13 文件 100.00% Funcs / 100.00% Lines）；
- [x] 运行 `bun run lint`、`bun run test`、Layer 2 覆盖率与严格 `tsc` 探针全量验收；
- [x] 复查变更执行路径复杂度与测试耦合度，更新 `doc/plan/zero-layer2/README.md` 状态后收尾。
