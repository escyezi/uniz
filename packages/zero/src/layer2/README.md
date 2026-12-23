# Zero 组合原语

这些工具通过 `@escyezi/zero` 公开入口导出，全部在内存中工作。注册表、管道和事件总线的蓝图各定义一个服务令牌，通过 `attach(r)` 在各 Host 内创建独立实例。

## 只声明扩展的插件

[`defineExtension(setup)`](extension/index.ts) 返回标准的 `PluginRegister`，等价于 `(r) => r.ext(setup)`。调用方仍从清单读取插件 ID，组装 `{ id, register }`。例如，[计数器插件](../../example/counter/plugin.ts) 可以这样写。

```ts
import { defineExtension } from "@escyezi/zero";
import { commands } from "../commands.ts";

export default defineExtension((ctx) => {
  let count = 0;
  commands.register(ctx, "ping", () => String(++count));
});
```

Host 在每次挂载时执行一次同步的 `setup(ctx)`，所以卸载后重挂会得到新的计数器。`ctx` 只在回调期间有效。返回 Promise 会触发 `ASYNC_NOT_SUPPORTED` 并回滚挂载。需要声明服务、任务或多个扩展回调时，直接使用 [`register(r)`](../layer0/README.md)。

## 选择登记位置

| 需求                                         | 写法                                                                                      | 清理时机                 |
| -------------------------------------------- | ----------------------------------------------------------------------------------------- | ------------------------ |
| 声明注册表、管道或总线                       | `commands.attach(r)`、`pipe.attach(r)`、`bus.attach(r)`                                   | 服务表随 Host 清空       |
| 装配前要求依赖完整，或需要异步装配和启停钩子 | `r.task` 或 `r.service` 声明 `deps`，用 `ctx.deps` 取得实例，传 `ctx` 作为 `DisposeScope` | 所属单元释放时           |
| 等待全部服务就绪后同步登记                   | `r.ext` 中使用蓝图的 `register`、`add`、`on` 或 `use`                                     | 撤下挂载时，早于单元释放 |

[命令示例](../../example/core/plugin.ts) 中的 `help` 通过任务登记，`hello` 通过扩展登记。两者归属于同一个插件。`help` 每次调用都读取最新命令表，能观察 [counter](../../example/counter/plugin.ts) 插拔带来的变化。

## 注册表与版本

- `createScopedMap<K,V>` 按键唯一、保留插入顺序。`createScopedList<V>` 支持重复值。条目按对象身份清理，冲突与缺失分别报 `ScopedError` 的 `DUPLICATE_KEY` 或 `KEY_NOT_FOUND`。
- `defineKeyedRegistry<K,V>` 支持显式键和 `keyOf` 自动提取，`defineListRegistry<V>` 提供列表蓝图。登记时先检查冲突，再登记清理，最后插入。条目归属来自 `scope.id`。
- `createDerived(source, project)` 和 `createDerived([s1, s2], project)` 按 `version` 惰性重算，支持多源、级联和 `undefined` 结果。读取新版本时丢弃过期值，计算抛错后可重算。

## 管道和事件

- `createPipeline<I,O>()` 的 `execute(input, terminal)` 按注册序调用中间件。`next` 至多调用一次，当前步骤完成后禁止迟到调用。`PipelineError` 给出 `DUPLICATE_NEXT_CALL` 或 `STALE_NEXT_CALL`，并标明索引与归属。`passthrough` 可作为直通末端。`definePipeline` 提供蓝图。
- `createEventBus<Events>(options?)` 的 `emit` 按注册序串行通知。单个监听器失败后仍会继续，没有错误处理器时最终聚合为 `EventBusError("LISTENER_FAILED")`。调用级 `onError` 优先于总线级设置。`EventSubscriber` 仅暴露订阅和观测。`defineEventBus` 提供蓝图，需要自定义总线时用 `r.service(bus.service, { create })` 绑定。
- 管道执行和总线通知都捕获当时的快照。卸载影响后续请求，在途工作继续。重挂追加到末尾，短路中间件可能改变后续节点的可达性。依赖同一服务的两个启动单元没有相互排序保证。需要全部贡献就绪时，可在 `onStart` 或运行期读取。

## 分层

[Sheriff](../../sheriff.config.ts) 约束内部依赖方向。Layer 2 门面只重导出各模块入口，模块间通过各自的 `index.ts` 通信。共享的 `_internal` 仅依赖 Layer 0，包根不导出其实现。用 `bun run arch` 和 `bun run lint` 检查分层及循环依赖。
