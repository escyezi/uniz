# Step 3 详细计划：`src/layer2/event_bus/` 多主题类型化事件总线

所属总体计划：[README.md](./README.md)  
状态：已完成（已通过全套门禁、100% Layer 2 覆盖率与严格 `tsc` 探针验收）  
日期：2026-12-18  
目标目录：`packages/zero/src/layer2/event_bus/`、`packages/zero/src/layer2/_internal/`  
目标测试：`packages/zero/test/layer2/event_bus_test.ts`

---

## 1. 目标与边界

本步在 Step 1（`ScopedList` + `Versioned`）与 Step 2（`Pipeline`）之上落地 **Layer 2 多主题类型化事件总线**，补齐纵横分离模型中的**1 对多旁路扇出通知**，同时抽离 Layer 2 内部共享层 `src/layer2/_internal/`（经由 Sheriff `layer:2:internal` 门禁禁止对外暴露）消除跨子模块的蓝图与校验胶水重复：

- **多主题类型化总线**：按领域聚合一组事件为单个 `ServiceDefinition` 令牌（同时支持 `interface` 与 `type` 事件映射，不要求索引签名），保持 `deps` 与 `host.inspect()` 整洁；
- **原生支持静态与动态双侧订阅**：`on(scope, event, listener)` 接收 `DisposeScope`（`BootContext` 与 `MountContext` 均自动满足）；静态插件走原生 `boot.run` / `boot.provide` + `deps`，动态插件提供 `defineEventBus.on(ctx, event, listener)` 一行便捷方法；
- **纯异步串行派发与快照隔离**：每次 `emit(event, payload, options?)` 捕获当次冻结监听者快照按注册序串行执行，兼容同步/异步监听者与 `PromiseLike`，消除同步/异步双通道抛错（Zalgo）与 `unhandledRejection`；
- **单订阅者故障隔离**：单条监听者失败绝不阻断后续监听者；未配置 `onError` 时全部执行完后聚合拒绝为 `EventBusError("LISTENER_FAILED")`；配置总线级或调用期 `onError` 时按序立即回调隔离（`onError` 自身失败静默隔离）；
- **零泄漏空桶回收**：某事件最后一个订阅者卸载后立即从内部 `Map` 清除空桶，并配合 `pendingAdds` 计数守护同步重入 `onDispose` 注册场景。

### 核心设计决策（已确认）

1. **多主题总线 + `EventSubscriber` 只读订阅视图**：
   - `EventSubscriber<Events>` 暴露 `on`、`listenerCount`、`size`、`version`（结构化满足 `Versioned`），隐藏 `emit`；`EventBus<Events>` 继承 `EventSubscriber<Events>` 并扩展 `emit`；
   - `EventBusDefinition<Events>` 仅提供单参数 `attach(boot)`、动态便捷 `on(ctx, event, listener)` 与 `use(ctx)`，刻意不提供 `def.emit(ctx, ...)`（避免在同步 `mount(ctx)` 内发起异步 `emit`）。
2. **纯异步串行 `emit(event, payload, options?)`**：
   - 始终显式传参 `payload`（`void` / `undefined` 载荷显式传 `undefined`），消除第 2 参数在 `payload` 与 `options` 之间的位置歧义；
   - 所有执行期校验失败（非法 `event` / 非法 `options` / 抛错 `options.onError` getter，即使在 0 监听者路径下）均收敛为 rejected `Promise`。
3. **`onError` 生效层级**：
   - `defineEventBus(id)` 与单参数 `attach(boot)` 均保持零配置无状态；若声明式总线需要绑定 Host 级默认 `onError`（如依赖上游 `loggerService`），直接使用原生 `boot.provide(busDef.service, { deps, create: (ctx) => createEventBus({ onError: ... }) })`；
   - 优先级：**调用期 `emit(..., { onError })` > 总线级 `createEventBus({ onError })` > 默认聚合拒绝 `EventBusError("LISTENER_FAILED")`**。
4. **Sheriff `layer:2:internal` 内部共享层**：
   - 在 `packages/zero/sheriff.config.ts` 中新增 `"src/layer2/_internal": "layer:2:internal"`，仅允许依赖 `layer:0`，仅允许被 `layer:2:module` 消费，禁止 `layer:2:facade` 重导出，统一收敛 `provideService`、`readFromMount`、`validateScope`、`validateTrimmedString`、`validateOptionalOptions`。
5. **暂不内置的策略能力**：
   - 不内置通配符订阅、优先级权重、`once` 包装、异步缓冲队列或背压控制；
   - 不暴露原始监听者数组或 `eventNames()`。

---

## 2. 目录与文件划分

```text
packages/zero/src/layer2/
├── _internal/
│   ├── blueprint.ts  # provideService、readFromMount
│   ├── validate.ts   # ValidatedScope、validateTrimmedString、validateOptionalOptions、validateScope
│   └── index.ts      # layer:2:internal 内部门面（严禁从 layer2/index.ts 导出）
└── event_bus/
    ├── errors.ts     # EventBusError、EventBusErrorCode、EventListenerFailure、EventBusErrorOptions
    ├── event_bus.ts  # createEventBus、EventBus、EventSubscriber、EventName、EventListener 等
    ├── definition.ts # defineEventBus、EventBusDefinition
    └── index.ts      # event_bus 子模块唯一公开门面
```

公开运行时导出白名单新增 **3 个**符号（Layer 2 总数由 10 增至 13）：
- `EventBusError`
- `createEventBus`
- `defineEventBus`

---

## 3. 实施检查清单

- [x] 更新 `packages/zero/sheriff.config.ts` 新增 `layer:2:internal` 规则，抽离 `src/layer2/_internal/` 并重构 `scoped/` 与 `pipeline/definition.ts` 复用；
- [x] 在 `packages/zero/src/layer2/event_bus/` 实现 `errors.ts`、`event_bus.ts`、`definition.ts`、`index.ts`；
- [x] 在 `packages/zero/src/layer2/index.ts` 重导出 `./event_bus/index.ts`，更新 `packages/zero/src/layer2/README.md` 与 `packages/zero/test/boundary/zero_dependencies_test.ts`；
- [x] 编写 `packages/zero/test/layer2/event_bus_test.ts` 覆盖多主题派发、静态/动态订阅、故障隔离、`onError`、并发快照、GC 回收与编译期类型契约（Layer 2 全 20 文件 100.00% Funcs / 100.00% Lines）；
- [x] 运行 `bun run lint`、`bun run test`、Layer 2 覆盖率与严格 `tsc` 探针全量验收；
- [x] 复查变更执行路径复杂度与测试耦合度，更新本文档及 `doc/plan/zero-layer2/README.md` 状态后收尾。
