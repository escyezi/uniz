# Layer 1 对抗性与恶意输入模糊测试计划（Adversarial Testing）

## 1. 目标与定位

Layer 0 明确不做运行期校验，全部输入校验、防御性快照、同步/thenable 拦截与错误聚合均由 Layer 1 承担。本目录专门构造**恶意、畸形、手造未冻结、带副作用 getter 或极端 JS 值**的插件与参数，验证 Layer 1 的安全边界在极端输入下不会崩溃、死锁、泄漏状态或吞掉原始错误。

### 覆盖源码与契约基线
- [validate.ts](../../../src/layer1/validate.ts)
- [errors.ts](../../../src/layer1/errors.ts)
- [scope.ts](../../../src/layer1/scope.ts)
- [host.ts](../../../src/layer1/host.ts)
- 契约说明：[layer1/README.md](../../../src/layer1/README.md) 第 4 节与第 7 节

---

## 2. 已知前置隐患（审计发现，须联动修复与回归锁定）

在审计 Layer 1 源码时已发现 1 处高严重度边界缺陷，应在本组测试落地时同步修复并写入回归用例：

1. **`formatErrorSummary` 遇无原型对象 / 抛错 `toString` 会抛 `TypeError`，并导致 `shutdown()` 永久挂起**：
   - 位置：[errors.ts](../../../src/layer1/errors.ts#L49-L54) 与 [host.ts](../../../src/layer1/host.ts#L459-L478)。
   - 根因：`formatErrorSummary(error)` 对非 `Error` 直接调用 `String(error)`，若某 `onDispose` 抛出 `Object.create(null)`、带抛错 `toString()`/`[Symbol.toPrimitive]()` 的对象，或 `.message` getter 抛错的 `Error` 子类，会抛出二次异常。
   - 严重后果：在 `shutdown()` 的 `void (async () => { ... })()` 中，一旦 `createDisposeError(...)` 抛异常，将跳过 `rejectShutdown(...)`，导致 **`host.shutdown()` 返回的 Promise 永远不 settle（死锁）并产生 unhandled rejection**；在 `unmount` / `mount` / `boot` 回滚中则会丢失原错误并抛出非 `ZeroError`。
   - 预期修复策略：`formatErrorSummary` 内使用安全的 `try/catch` 兜底（如 `"[unformattable error]"`），同时给 `shutdown()` 内部 async IIFE 外层加 `try/catch` 保障 `rejectShutdown` 必然被调用。

---

## 3. 详细测试矩阵（7 大对抗分组）

### 3.1 极端抛错值矩阵（Non-Error & Hostile Throws）
构造以下抛错载荷集合：
- `null`、`undefined`、`0`、`""`、`NaN`、`10n`、`Symbol("boom")`
- `Object.create(null)`（无原型对象）
- `{ toString() { throw new Error("evil toString"); } }`
- `{ [Symbol.toPrimitive]() { throw new Error("evil primitive"); } }`
- `new Proxy({}, { get() { throw new Error("evil proxy"); } })`
- `Error` 子类且 `.message` / `.name` getter 抛错

逐一在以下 7 条错误通道中触发并验证：
1. `boot()` 主失败（无清理错误 → 原样 `Object.is` 透传）
2. `boot()` 主失败 + 静态回滚 `onDispose` 抛极端值（→ `ROLLBACK_FAILED`，保留 `cause` 与 `errors`）
3. `mount()` 主失败（原样透传）与主失败 + 回滚抛极端值（→ `ROLLBACK_FAILED`）
4. `mountAll()` 中途失败 + 前序插件回滚抛极端值（→ `ROLLBACK_FAILED`）
5. `unmount()` 动态 `onDispose` 抛极端值（→ `DISPOSE_FAILED`，且后续钩子继续执行）
6. `shutdown()` Phase 1 动态 `onDispose` 抛极端值（→ `DISPOSE_FAILED`，Promise 必定 settle，绝不挂起）
7. `shutdown()` Phase 2 静态 `onDispose` 抛极端值（→ `DISPOSE_FAILED`，Promise 必定 settle，宿主进入 `stopped`）

### 3.2 Falsy 合法 Service 值与异步 `undefined` 边界
- `boot.provide` 的 `create()` 分别以**同步**与**异步（`async` / custom thenable）**方式返回：`null`、`false`、`0`、`-0`、`""`、`NaN`、`0n`。
  - 断言：`boot()` 成功；`host.use`、`host.tryUse`、下游 `ctx.deps`、`ctx.optDeps`、动态 `ctx.use`/`ctx.tryUse` 均以 `Object.is` 精确返回原值（不把 falsy 当成缺失）。
- `boot.provide` 的 `create()` 返回 `Promise.resolve(undefined)` 或自定义 thenable resolve `undefined`。
  - 断言：报 `INVALID_SERVICE_VALUE`，触发自身与上游已注册 `onDispose` 回滚，宿主转 `stopped`。

### 3.3 原型链、特殊属性键与 `isPlainObject` 攻击
- `deps` / `optDeps` 传入 `Object.create(null)` 构造的字典：断言合法通过，且能正常注入服务。
- `deps` / `optDeps` 使用自有属性键 `"__proto__"`、`"constructor"`、`"toString"`、`"valueOf"`、`"hasOwnProperty"`：断言在 `ctx.deps` / `ctx.optDeps` 上均作为冻结的自有数据属性安全暴露，无原型污染。
- `deps` / `optDeps` 传入非 plain object：`null`、原始类型（`42` / `"x"` / `true` / `Symbol()`）、函数、`[]`、`new Map()`、`new Date()`、自定义类实例、`{ __proto__: svc }`（改变原型而非自有键）→ 均报 `INVALID_ARGUMENT`。
- `deps` / `optDeps` 对象上挂有 Symbol 键、不可枚举自有属性、或挂载在原型上的继承属性 → 仅读取自有可枚举字符串键，不误报、不越权解析。

### 3.4 TOCTOU、漂移 Getter 与外部可变性攻击
- **单次读取快照验证**：
  - `StaticPluginDefinition` 的 `id` / `kind` / `register` 设为第 2 次读取即翻脸的 getter；
  - `DynamicPluginDefinition` 的 `id` / `kind` / `mount` 设为第 2 次读取即翻脸的 getter；
  - `ServiceDefinition` 的 `id` 设为第 2 次读取返回空串或不同字符串的 getter；
  - `provide` / `run` 的 `spec` 上 `deps` / `optDeps` / `create` / `execute` 均为单次有效 getter。
  - 断言：全部属性仅被读取一次，整个生命周期使用注册当下快照。
- **调用后篡改输入容器**：
  - 传入 `boot(list)` / `mountAll(list)` 后，在首个插件回调内 `list.push(...)` / `list.length = 0` / 替换元素；
  - `boot.provide` 后立即修改传入的 `spec`、`deps`、`optDeps` 对象；
  - 断言：不影响已快照的列表与依赖图。
- **已挂载手造动态插件被外部篡改**：
  - 手造未冻结对象 `{ id: "mut", kind: "dynamic", mount(ctx) { ... } }` 挂载成功后，将 `plugin.id` 改为 `""` 或其他活跃插件的 `id`，或将 `plugin.kind` / `plugin.mount` 改坏：
    - 验证 `unmount(plugin)` 按入参校验规则报 `INVALID_ARGUMENT`（不会静默删错或破坏状态）；
    - 验证 `shutdown()` 仍能凭内部快照 `entry` 正常逆序卸载该插件并执行其 `onDispose`，无状态滞留。

### 3.5 Thenable 边缘攻击
- **函数型 thenable**：`Object.assign(() => {}, { then() { called = true; } })`：
  - 作为 `register()`、`mount()`、动态 `onDispose()` 返回值 → 必报 `ASYNC_NOT_SUPPORTED`，且 `called === false`；
  - 作为静态 `create()` 返回值 → 视为合法 thenable 并被正常 `await`。
- **`.then` getter 抛错的对象**：`Object.defineProperty({}, "then", { get() { throw err; } })`：
  - 在 `register()` / `mount()` / `create()` / 动态 `onDispose()` 返回该对象时，验证异常被捕获、对应上下文立即撤销、`syncBusy` 复位、回滚与清理完整执行。
- **延迟 reject 的原生 Promise**：从 `register()` / `mount()` / 动态 `onDispose()` 返回在下一微任务才 reject 的 `Promise`，确认附加了静默 `.catch()`，全局零 `unhandledRejection`。

### 3.6 畸形 ID、稀疏数组与非法 Hook
- 含各类空白字符的首尾空白 `id`：`"\tcore"`、`"core\n"`、`"\r core"`、`"\u00A0core"`、`"   "`、`""` → 全部报 `INVALID_ARGUMENT`。
- 非字符串 `id`：`123`、`null`、`undefined`、`Symbol("a")`、`{ toString: () => "ok" }` → 全部报 `INVALID_ARGUMENT`。
- 稀疏数组 `new Array(2)` 或 `[validPlugin, ,]` 传入 `boot` / `mountAll` → 报 `INVALID_ARGUMENT`，且零副作用（未执行任何插件回调）。
- `onDispose` 传入 `null`、`undefined`、`{}`、数字、带 `call` 方法的普通对象 → 注册当下立即报 `INVALID_ARGUMENT` 且不写入钩子栈。

### 3.7 `ZeroError` 构造与不可变性边界
- 传入 `options.errors` 数组后外部执行 `arr.push("tamper")`，断言 `err.errors` 未受影响且 `Object.isFrozen(err.errors) === true`；
- 省略 `options` 或省略 `cause` 字段时，断言 `"cause" in err === false` 且 `err.errors === undefined`；
- 传入 `{ cause: undefined }` 时，断言 `"cause" in err === true` 且 `err.cause === undefined`。

---

## 4. 测试文件规划与退出标准

- **建议测试文件**：
  - `packages/zero/test/verification/adversarial/adversarial_errors_test.ts`（第 3.1、3.7 节）
  - `packages/zero/test/verification/adversarial/adversarial_inputs_test.ts`（第 3.2~3.6 节）
- **运行命令**：
  - `bun test packages/zero/test/verification/adversarial`
- **退出标准**：
  - 第 2 节前置隐患完成修复并通过全部极端抛错回归用例；
  - 全套对抗用例通过，全局 `unhandledRejection` 计数为 `0`，无超时挂起用例。
