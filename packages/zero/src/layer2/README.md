# `@escyezi/zero` Layer 2 — 零依赖通用组合原语

Layer 2 位于 `@escyezi/zero` 包内，承载构建在 Layer 0 与 Layer 1 公开 API 之上的**零外部依赖、纯内存、领域无关的基础组合原语**，并由包根 `src/index.ts` 统一对外重导出（包外消费方直接从 `@escyezi/zero` 导入即可）。

## 分层与封装约束（由 Sheriff 强制校验）

1. **严格零外部依赖**：仅允许使用标准 ESNext / Web API 与包内相对路径导入，禁止引入任何第三方包及 `node:*` / `bun:*`。
2. **门面与子模块单向依赖**：
   - 门面 `src/layer2/index.ts`（`layer:2:facade`）仅允许重导出 `src/layer2/<module>/index.ts`（`layer:2:module`），不可直接导入 `layer0` / `layer1`；
   - 子模块 `src/layer2/<module>/`（`layer:2:module`）允许导入 `../../layer0/index.ts`、`../../layer1/index.ts` 以及同层其他子模块的 `../<module>/index.ts`，禁止深导任何内部私有文件，也禁止反向导入 `src/layer2/index.ts` 或包根 `src/index.ts`。
3. **禁止反向依赖**：`layer0`（`noDependencies`）与 `layer1`（仅依赖 `layer:0`）绝不允许导入 `layer2`。
4. **子模块封装约定**：在 `src/layer2/` 下新增独立通用工具时，按子目录 + `index.ts`（如 `src/layer2/scoped/index.ts`、`src/layer2/derived/index.ts`）组织，并由 `src/layer2/index.ts` 汇总重导出，由 Sheriff 自动维持模块间封装边界。

---

## 已实现模块

### `derived` — 面向 `Versioned` 的懒派生缓存原语

位于 `src/layer2/derived/`，零内部与外部依赖，提供：

- **`Versioned`**：拉模式版本变更最小契约（`{ readonly version: number }`），`ScopedMap`、`ScopedList`、`AutoKeyedRegistry`、`DerivedValue` 以及未来管道/业务自定义 Service 均结构化满足该协议。
- **`createDerived(source, project)` / `createDerived([s1, s2, ...], project)`**：返回冻结的 `DerivedValue<R>`（同时实现 `Versioned`，支持继续级联），提供惰性求值、版本记忆化、多源元组组合、支持返回 `undefined`、异常不污染缓存、过期旧值随 `.version` / 重算释放及重入保护。

### `scoped` — 作用域数据结构与声明式单令牌注册表

位于 `src/layer2/scoped/`，仅依赖 Layer 0 门面（与 `derived` 零耦合），提供：

- **底层 `DisposeScope` 容器**：
  - `createScopedMap<K, V>(options?)`：按 `key` 唯一注册的键值容器，保留插入序并暴露 `readonly version`；严格遵守“先校验冲突 → 再挂 `scope.onDispose`（按条目对象引用精准摘除）→ 最后提交状态”的三步安全注册纪律。
  - `createScopedList<V>()`：保序多值容器，允许重复值与同 owner 多次追加，暴露 `readonly version`，卸载时按条目引用精准摘除。
  - `ScopedError`（错误码 `"DUPLICATE_KEY" | "KEY_NOT_FOUND"`，支持 `error.is(...)` 类型收窄）。
- **声明式单令牌注册表**：
  - `defineKeyedRegistry<K, V>(id, options?)`（支持显式 key 与 `keyOf` 自动提 key 两个重载）与 `defineListRegistry<V>(id)`。
  - 生成无状态蓝图与唯一 `ServiceDefinition`（`registry.service`）：静态插件在 `register(boot)` 中通过 `registry.attach(boot)` 一行挂载，业务 Service 直接依赖 `registry.service` 并可按需搭配 `createDerived` 消费；静态贡献方使用原生 `boot.run` / `boot.provide` + `deps`，动态贡献方使用一行 `registry.register(ctx, ...)` / `registry.add(ctx, ...)` 完成挂载与自动清理。
  - **静态启动读时机约定**：在 Layer 1 拓扑图中，静态 `boot.run` 贡献方不会形成指向业务 Service `boot.provide` 的上游依赖边；因此消费声明式注册表的静态 Service 应通过 `createDerived` 或运行期按需读取，不要在 `create()` 期间急切拍快照。
