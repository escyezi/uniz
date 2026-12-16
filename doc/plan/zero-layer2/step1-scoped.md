# Step 1 详细计划：`src/layer2/scoped/` 与 `src/layer2/derived/` 作用域容器、注册表与懒派生原语

所属总体计划：[README.md](./README.md)  
状态：已完成（已按 [step1-scoped-review2.md](./step1-scoped-review2.md) `R2-02` 移除 `deriveEach` 并抽离 `src/layer2/derived/`，并按 [step1-scoped-review3.md](./step1-scoped-review3.md) 完成三次审查收口）  
目标目录：`packages/zero/src/layer2/scoped/`、`packages/zero/src/layer2/derived/`  
目标测试：`packages/zero/test/layer2/scoped_test.ts`、`packages/zero/test/layer2/derived_test.ts`

---

## 1. 目标与边界

本步解决两个递进问题：
1. **底层安全容器**：提供 2 个零策略假设的 `DisposeScope` 绑定基础数据结构（`ScopedMap`、`ScopedList`），封装冲突校验、三步安全注册、条目引用精准清理、只读快照与 `version` 计数；
2. **业务 Service 无感知消费（方案 A）**：在此之上提供两块薄封装，让业务 Service **无需自己管理注册表、无需转发 `register(scope, ...)`、也无需手动盯 `version` 刷新缓存**：
   - **声明式独立注册表**（`defineKeyedRegistry` / `defineListRegistry`）：一行声明、一行 `attach(boot)` 装配、动态插件一行注册；将“接收注册”剥离到零依赖的极薄静态 Service 中，天然打破静态环且支持消费方自身热插拔；
   - **独立懒派生原语**（`src/layer2/derived/`：`Versioned` / `DerivedValue` / `createDerived`）：面向 `{ readonly version: number }` 协议按版本懒重算，支持单源、多源元组组合与级联派生；`deriveEach` 经二次审查确认移除，按条重型缓存由具体业务 Service 局部 `WeakMap` 按需实现。

### 核心设计决策（已确认）
- **单令牌设计**：每个声明式注册表仅创建 **1 个** `ServiceDefinition`（`registry.service`），不拆 `reader`/`writer` 双令牌（两者挂在同一导出对象上本身无法构成硬隔离，拆成双令牌只会让 `host.inspect()` 与依赖图白白翻倍）；
- **静态注册不加语法糖**：静态插件直接使用 Layer 0 原生 `boot.run` / `boot.provide` 并在 `deps` 中声明 `registry.service`，保持与 Layer 0 心智模型 100% 一致；动态插件因 `MountContext` 同时具备 `use` 与 `onDispose`，提供一行便捷方法（`register` / `add` / `use`）；
- **暂不引入 `ScopedCell` 与策略化衍生容器**：
  - 多实现切换（如模型/STT/TTS）优先通过 `KeyedRegistry` + 业务路由解决，双向消息解耦留待后续管道方案讨论，因此暂不引入单值槽 `Cell`；
  - 排序权重、多选一策略及按条重型编译缓存等由具体业务 Service 基于 `createDerived` 或局部 `WeakMap` 自行表达，不固化进 Layer 2；
- **不做 `onChange` 回调与基类继承**：避免回调重入坑与继承链耦合。

---

## 2. 典型使用体感

```ts
// 1. 定义声明式注册表（service.ts，无状态蓝图，多 Host 完全隔离）
export const toolRegistry = defineKeyedRegistry<string, Tool>("uni:tools", {
  keyOf: (tool) => tool.name,
});

// 2. 静态装配与业务 Service 实现（业务 Service 完全不管理注册逻辑）
export default defineStaticPlugin("tools", (boot) => {
  toolRegistry.attach(boot); // 一行挂载唯一静态 Service "uni:tools"

  boot.provide(toolRuntimeService, {
    deps: { tools: toolRegistry.service },
    create: ({ deps: { tools } }) => {
      // 独立面向 Versioned 的懒派生索引：按容器 version 自动失效重算
      const sortedIndex = createDerived(tools, (reg) =>
        [...reg.values()].sort((a, b) => a.name.localeCompare(b.name)),
      );
      return {
        get(name: string) {
          return tools.get(name);
        },
        list() {
          return sortedIndex.get();
        },
      };
    },
  });

  // 静态插件贡献：原生 boot.run + deps，零魔法
  boot.run("register-builtin-tools", {
    deps: { tools: toolRegistry.service, db: dbService },
    execute: (ctx) => {
      ctx.deps.tools.register(ctx, createPingTool(ctx.deps.db));
    },
  });
});

// 3. 动态插件贡献：一行完成 ctx.use + onDispose
export default defineDynamicPlugin("memo", (ctx) => {
  toolRegistry.register(ctx, memoWriteTool);
});
```

---

## 3. 目录与文件划分

保持单文件单一职责、内部依赖严格单向无环，仅依赖 `../../layer0/index.ts`：

```text
packages/zero/src/layer2/
├── derived/
│   ├── derived.ts    # Versioned、DerivedValue、createDerived（单源 / 多源元组重载）
│   └── index.ts      # derived 子模块唯一公开门面
└── scoped/
    ├── errors.ts     # ScopedError、ScopedErrorCode、ScopedErrorOptions
    ├── validate.ts   # scope/id/label/value 单次读取校验
    ├── list.ts       # createScopedList + ScopedList / ScopedListView / ScopedEntry
    ├── map.ts        # createScopedMap + ScopedMap / ScopedMapView / ScopedMapEntry
    ├── registry.ts   # defineKeyedRegistry / defineListRegistry
    └── index.ts      # scoped 子模块唯一公开门面
```

内部依赖方向：
- `derived/derived.ts`：零内部依赖（纯 ESNext）
- `scoped/errors.ts`：无内部依赖
- `scoped/validate.ts` → `../../layer0/index.ts`（仅 `import type { DisposeScope }`）
- `scoped/list.ts` → `../../layer0/index.ts`、`./validate.ts`
- `scoped/map.ts` → `../../layer0/index.ts`、`./errors.ts`、`./validate.ts`、`import type { ScopedEntry }` from `./list.ts`
- `scoped/registry.ts` → `../../layer0/index.ts`（`defineService` 及上下文类型）、`./validate.ts`、`./map.ts`、`./list.ts`
- `derived/` 与 `scoped/` 彼此零导入依赖，通过 `readonly version: number` 结构化兼容 `Versioned` 协议

---

## 4. 统一规则与不变量

### 4.1 Scope 单次读取与校验（`validate.ts`）
对所有接收 `scope: DisposeScope` 的注册/追加方法：
1. 校验 `scope` 为非 `null` 对象；
2. **单次读取** `const owner = scope.id` 与 `const onDispose = scope.onDispose`（防御未冻结对象上的 getter 漂移）；
3. 校验 `owner` 为非空无首尾空白字符串、`typeof onDispose === "function"`，不满足抛 `TypeError`；
4. 挂钩时调用 `onDispose.call(scope, cleanup)`；若 `scope` 已被 Layer 1 撤销，原样透传 `ZeroError("CONTEXT_REVOKED")`。

### 4.2 禁止 `undefined` 作为注册值
- 与 Layer 1 `boot.provide` 禁止返回 `undefined` 一致，容器均拒绝 `value === undefined`（抛出 `TypeError`）；`null`、`0`、`false`、`""` 均允许。
- `get()` 返回 `undefined` 严格等价于“未注册”，无二义性。

### 4.3 三步安全注册与条目身份删除
1. **先校验**：完成 `scope`、`value`、`keyOf(value)`（如配置）与重复 key 冲突校验；任一失败直接抛错，绝不调用 `scope.onDispose`；
2. **再挂钩**：构造本次注册独有的冻结 `entry` 对象并调用 `onDispose.call(scope, cleanup)`；`cleanup` 内仅当容器中仍持有该精确 `entry` 引用（`===`）时才删除并递增 `version`；
3. **后写入**：写入内部存储并递增 `version`（保证此步骤不再抛错）。

### 4.4 `version` 单调递增与不可变快照
- `version` 初始为 `0`，仅在内部发生实质状态变更时 `+1`；校验失败、撤销抛错、重复触发同一清理钩子均**不递增**；
- `keys()`、`values()`、`entries()` 均返回冻结数组与冻结条目对象，外部修改不影响内部状态。

### 4.5 独立懒派生原语语义（`derived/derived.ts`）
- **`Versioned`**（`{ readonly version: number }`）：最小拉模式变更协议，由 `ScopedMap` / `ScopedList` / `AutoKeyedRegistry` / `DerivedValue` 及自定义 Service 结构化满足，零显式耦合；
- **`createDerived(source, project)` / `createDerived([s1, s2, ...], project)`** 返回冻结的 `DerivedValue<R>`（同时实现 `Versioned`，支持继续级联组合）：
  - 惰性计算：首次调用 `get()` 或任一上游 `version` 变化时才执行 `project`，上游版本未变时 O(1) 复用上次结果；
  - 多源原子同步：多源元组组合采用本地单调版本号，遍历读取各源 `version` 时先暂存再提交，避免中途抛错污染已观测版本；
  - 异常与变更保护：若 `project` 抛错不污染缓存；若 `project` 执行期间上游版本发生变化，本次返回瞬时结果但不写入过期缓存；
  - 重入保护：若 `project` 内部递归（含互递归）读取同一个 `DerivedValue.get()`，立即抛出 `Error` 避免栈溢出；
  - 支持 `project` 返回 `undefined`（内部用独立标志位记录缓存是否有效），并在读取 `.version` 或重算前主动释放过期缓存引用以利 GC。
- 经二次审查确认移除 `deriveEach`（详见 [step1-scoped-review2.md](./step1-scoped-review2.md) `R2-02`）。

### 4.6 错误模型（`errors.ts`）
```ts
export type ScopedErrorCode = "DUPLICATE_KEY" | "KEY_NOT_FOUND";

export interface ScopedErrorOptions {
  readonly label?: string;
  readonly key?: unknown;
  readonly owner?: string;
}

export class ScopedError<
  C extends ScopedErrorCode = ScopedErrorCode,
> extends Error {
  readonly code: C;
  readonly label?: string;
  readonly key?: unknown;
  readonly owner?: string;

  constructor(code: C, message: string, options?: ScopedErrorOptions);

  /** 类型收窄辅助，对齐 Layer 1 `ZeroError.is()` 风格 */
  is<K extends ScopedErrorCode>(code: K): this is ScopedError<K>;
}
```
> 约定：非法参数（非法 `scope`、空白 `id`/`label`、`undefined` 值、非函数 `project`/`keyOf`）抛标准 `TypeError`；容器业务冲突/缺失抛 `ScopedError`；`scope` 已撤销透传 `ZeroError("CONTEXT_REVOKED")`。

---

## 5. 公开 API 精确设计

### 5.1 公共条目与独立派生原语（`derived/derived.ts`）
```ts
export interface ScopedEntry<V> {
  readonly owner: string;
  readonly value: V;
}

export interface ScopedMapEntry<K, V> extends ScopedEntry<V> {
  readonly key: K;
}

export interface Versioned {
  readonly version: number;
}

export interface DerivedValue<R> extends Versioned {
  /** 返回当前最新派生结果；上游 `version` 未变时直接命中缓存。 */
  get(): R;
  /** 当前派生版本号；读取时同时释放已过期的旧缓存引用。 */
  readonly version: number;
}

export function createDerived<S extends Versioned, R>(
  source: S,
  project: (source: S) => R,
): DerivedValue<R>;
export function createDerived<
  S extends readonly [Versioned, ...Versioned[]],
  R,
>(sources: S, project: (sources: Readonly<S>) => R): DerivedValue<R>;
```

### 5.2 底层容器（`scoped/map.ts` / `scoped/list.ts`）

#### `ScopedMap<K, V>`
```ts
export interface ScopedMapOptions {
  readonly label?: string;
}

export interface ScopedMapView<K, V> {
  has(key: K): boolean;
  get(key: K): V | undefined;
  /** @throws {ScopedError<"KEY_NOT_FOUND">} `key` 未注册。 */
  require(key: K): V;
  ownerOf(key: K): string | undefined;
  keys(): readonly K[];
  values(): readonly V[];
  entries(): readonly ScopedMapEntry<K, V>[];
  readonly size: number;
  readonly version: number;
}

export interface ScopedMap<K, V> extends ScopedMapView<K, V> {
  /**
   * 按唯一 key 注册值并绑定到 `scope`。
   * @throws {TypeError} `scope` 非法或 `value` 为 `undefined`。
   * @throws {ScopedError<"DUPLICATE_KEY">} `key` 已被占用。
   * @throws {ZeroError} `scope` 已撤销（`CONTEXT_REVOKED`）。
   */
  register(scope: DisposeScope, key: K, value: V): void;
}

export function createScopedMap<K, V>(
  options?: ScopedMapOptions,
): ScopedMap<K, V>;
```

#### `ScopedList<V>`
```ts
export interface ScopedListView<V> {
  values(): readonly V[];
  entries(): readonly ScopedEntry<V>[];
  readonly size: number;
  readonly version: number;
}

export interface ScopedList<V> extends ScopedListView<V> {
  /**
   * 追加条目并绑定到 `scope`。
   * @throws {TypeError} `scope` 非法或 `value` 为 `undefined`。
   * @throws {ZeroError} `scope` 已撤销（`CONTEXT_REVOKED`）。
   */
  add(scope: DisposeScope, value: V): void;
}

export function createScopedList<V>(): ScopedList<V>;
```

### 5.3 声明式单令牌注册表（`registry.ts`）

#### `defineKeyedRegistry`（支持显式 key 与 `keyOf` 自动提 key 两个重载）
```ts
export interface AutoKeyedRegistry<K, V> extends ScopedMapView<K, V> {
  /**
   * 通过预配置的 `keyOf(value)` 提取 key 并注册到 `scope`。
   * @throws {TypeError} `scope` 非法或 `value` 为 `undefined`。
   * @throws {ScopedError<"DUPLICATE_KEY">} 提取出的 key 已被占用。
   * @throws {ZeroError} `scope` 已撤销（`CONTEXT_REVOKED`）。
   */
  register(scope: DisposeScope, value: V): void;
}

export interface KeyedRegistryDefinition<K, V> {
  readonly id: string;
  readonly service: ServiceDefinition<ScopedMap<K, V>>;
  /** 在静态插件 register(boot) 中一行挂载该注册表服务。 */
  attach(boot: BootRegisterContext): void;
  /** 动态插件一行注册：等价于 `ctx.use(registry.service).register(ctx, key, value)`。 */
  register(ctx: MountContext, key: K, value: V): void;
  /** 动态插件一行读取：等价于 `ctx.use(registry.service)`。 */
  use(ctx: MountContext): ScopedMap<K, V>;
}

export interface AutoKeyedRegistryDefinition<K, V> {
  readonly id: string;
  readonly service: ServiceDefinition<AutoKeyedRegistry<K, V>>;
  attach(boot: BootRegisterContext): void;
  /** 动态插件一行注册（自动通过 `keyOf` 提取 key）。 */
  register(ctx: MountContext, value: V): void;
  use(ctx: MountContext): AutoKeyedRegistry<K, V>;
}

export interface KeyedRegistryOptions {
  readonly label?: string;
  readonly keyOf?: undefined;
}

export interface AutoKeyedRegistryOptions<K, V> {
  readonly label?: string;
  readonly keyOf: (value: V) => K;
}

export function defineKeyedRegistry<K, V>(
  id: string,
  options: AutoKeyedRegistryOptions<K, V>,
): AutoKeyedRegistryDefinition<K, V>;
export function defineKeyedRegistry<K, V>(
  id: string,
  options?: KeyedRegistryOptions,
): KeyedRegistryDefinition<K, V>;
```

#### `defineListRegistry`
```ts
export interface ListRegistryDefinition<V> {
  readonly id: string;
  readonly service: ServiceDefinition<ScopedList<V>>;
  attach(boot: BootRegisterContext): void;
  add(ctx: MountContext, value: V): void;
  use(ctx: MountContext): ScopedList<V>;
}

export function defineListRegistry<V>(id: string): ListRegistryDefinition<V>;
```
- `id` 在 `define*Registry` 调用当下即校验为非空无首尾空白字符串（否则抛 `TypeError`）；
- `options.label` 省略时默认采用 `id`，冲突报错天然带清晰上下文；
- 返回的 `*RegistryDefinition` 经 `Object.freeze` 冻结；
- `attach(boot)` 内部直接调用 `boot.provide(service, { create: () => ... })`（若 `boot` 非法或已撤销，自然触发校验或 Layer 1 报错）。

---

## 6. 配套门禁与测试验证计划

### 6.1 导出边界测试同步更新
更新 `packages/zero/test/boundary/zero_dependencies_test.ts`：
- 将原先写死的 5 个运行时符号断言改为按层显式清单断言（Layer 0 + Layer 1 + Layer 2 新增的 **6 个**运行时导出：`ScopedError`、`createDerived`、`createScopedList`、`createScopedMap`、`defineKeyedRegistry`、`defineListRegistry`）；
- 保持 Sheriff 架构验证与零外部依赖校验全绿。

### 6.2 单元测试矩阵（`packages/zero/test/layer2/scoped_test.ts`、`packages/zero/test/layer2/derived_test.ts`）
1. **三步安全注册与撤销防污染（覆盖 `ScopedMap`、`ScopedList`、`AutoKeyedRegistry`）**：
   - 冲突失败时不调用 `scope.onDispose`；`keyOf(value)` 抛错时不调用 `scope.onDispose`；
   - `scope.onDispose` 抛错（或真实 Layer 1 撤销后抛 `ZeroError("CONTEXT_REVOKED")`）时容器 `size` 与 `version` 零变化；
   - 条目身份精准删除：A 卸载 → B 注册同 key → 重复触发 A 旧清理钩子，不误删 B 且 `version` 不变；
   - 单次读取防御：一次性 getter 构造的 `scope.id` / `scope.onDispose` 不产生 TOCTOU 漂移；
   - 拒绝 `value === undefined`（抛 `TypeError`），允许 `null`/`0`/`false`/`""`；容器句柄与快照均冻结，且存活自定义 `DisposeScope` 在释放或注册失败后不强引用旧 `key` / `value`。
2. **各基础容器专项**：
   - `ScopedMap`：插入序、`require` 抛 `KEY_NOT_FOUND`、冲突抛 `DUPLICATE_KEY`（含 `owner`/`key`/`label`）、对象/Symbol/`__proto__` key、同版本快照缓存复用；
   - `ScopedList`：允许重复值与同 owner 多次追加、中间条目卸载不乱序、同版本快照缓存复用。
3. **独立 `createDerived` 专项（`derived_test.ts`）**：
   - 懒求值：未读取前不执行 `project`；同一 `version` 多次读取只执行一次；
   - 单源、多源元组组合与深层线性级联（无指数放大），兼容 `ScopedMap`、`ScopedList`、`AutoKeyedRegistry` 与自定义 `Versioned`；
   - 异常与重入：`project` 抛错不污染缓存；递归/互递归重入立即抛错；变更期间不缓存过期结果；返回 `undefined` 正常命中缓存；读取 `.version` / 重算前释放过期旧值供 GC 回收。
4. **声明式注册表与 Layer 1 `Host` 真实集成**：
   - 静态插件 `attach(boot)` 仅注册 1 个 boot unit（通过 `host.inspect()` 验证）；
   - 静态 `boot.run`（原生 `deps`）与动态 `mount`（一行 `registry.register`/`add`）共同写入，业务 Service 通过 `createDerived` 消费且完全不暴露注册方法；
   - 动态 `mount` 与批量 `mountAll` 中途撞 key 失败回滚 → 此前全部写入零泄漏回滚；
   - 已撤销 `BootRegisterContext` / `MountContext` 对三类注册表调用均透传 `ZeroError("CONTEXT_REVOKED")` 且无状态污染；
   - 动态热替换（`unmount(v1)` → `mount(v2)`）→ `AutoKeyedRegistry` 无缝接替且派生索引自动更新；
   - 两个独立 `Host` 共用同一份 `define*Registry` 定义 → 运行期状态 100% 隔离互不干扰；
   - `host.shutdown()` 两段停机后，动态与静态条目均彻底清空。

---

## 7. 实施检查清单

1. 在 `packages/zero/src/layer2/derived/` 创建 `derived.ts`、`index.ts`，在 `packages/zero/src/layer2/scoped/` 创建 `errors.ts`、`validate.ts`、`list.ts`、`map.ts`、`registry.ts`、`index.ts`；
2. 在 `packages/zero/src/layer2/index.ts` 重导出 `./derived/index.ts` 与 `./scoped/index.ts`，并同步更新 `packages/zero/src/layer2/README.md`；
3. 更新 `packages/zero/test/boundary/zero_dependencies_test.ts` 的公开运行时导出白名单；
4. 编写 `packages/zero/test/layer2/scoped_test.ts` 与 `packages/zero/test/layer2/derived_test.ts` 覆盖第 6.2 节全部用例；
5. 在 `uniz` 根目录运行 `bun run fmt`、`bun run lint`、`bun run test` 全量验证；
6. 复查公开 API 表面与测试耦合度后收尾。
