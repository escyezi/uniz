# Zero 内存 Host

从 `@escyezi/zero` 导入 `createHost`。调用方从清单获取 ID，从 [plugin.ts](../../example/core/plugin.ts) 导入同步入口，组装成 `PluginDefinition`。Host 不读文件，也不解析清单。

## 可运行示例

在仓库根运行 `bun packages/zero/example/main.ts`。完整代码见 [main.ts](../../example/main.ts)，其中 `core` 提供命令表、问候服务、帮助任务和扩展，`counter` 只挂载计数命令。

```ts
import { createHost, type PluginDefinition } from "@escyezi/zero";
import { commands } from "./commands.ts";
import coreManifest from "./core/manifest.json" with { type: "json" };
import registerCore from "./core/plugin.ts";
import counterManifest from "./counter/manifest.json" with { type: "json" };
import registerCounter from "./counter/plugin.ts";

const core: PluginDefinition = { id: coreManifest.id, register: registerCore };
const counter: PluginDefinition = { id: counterManifest.id, register: registerCounter };
const host = createHost();
await host.boot([core, counter]);

try {
  await host.start();
  const registry = host.use(commands.service);
  registry.require("help")();     // "help,hello,ping"
  registry.require("ping")();     // "1"
  registry.require("ping")();     // "2"
  host.unmount(counter.id);      // true
  registry.require("help")();     // "help,hello"
  host.unmount(counter.id);      // false
  host.mount(counter);
  registry.require("ping")();     // "1"
  host.unmount(counter.id);      // true
} finally {
  await host.shutdown();
}
```

## 注册和挂载

| 本次注册的声明           | `await host.boot(definitions)` | `host.mount(definition)` 和 `host.mountAll(definitions)` |
| ------------------------ | ------------------------------ | -------------------------------------------------------- |
| 只有扩展                 | 初始挂载，允许按 ID 卸载       | 允许，挂载后可按 ID 卸载                                 |
| 任意服务或任务，可含扩展 | 常驻，随 Host 清理             | 整批报 `PLUGIN_REQUIRES_BOOT`                            |
| 没有声明                 | `INVALID_ARGUMENT`             | `INVALID_ARGUMENT`                                       |

`boot` 返回 `Promise<void>`，`mount` 和 `mountAll` 同步返回 `void`。`boot([])` 和 `mountAll([])` 均合法。通过 `host.inspect().plugins.filter(p => p.removable)` 查询可以独立卸载的插件。

1. [Host](host.ts) 在访问输入前建立阶段和重入保护，复制列表。[插件表](plugin_registry.ts) 校验批内和活跃身份，每项 ID 与入口只读取一次。ID 必须是无首尾空白的非空字符串，重复对象或 ID 报 `DUPLICATE_PLUGIN`。
2. [收集器](collector.ts) 逐个调用入口，每次注册一个短期 Registrar。[声明](../layer0/README.md) 按插件保存。运行期先检查整批有无启动单元，拒绝时不会运行任何扩展。
3. 初始装配时，[规划器](planner.ts) 只排序 `service` 和 `task`。[UnitRuntime](unit_runtime.ts) 串行解析依赖、执行回调、绑定服务，保存本轮生命周期钩子。Host 冻结[服务表](registry.ts)。
4. [MountRuntime](mount_runtime.ts) 按插件输入顺序和插件内声明顺序执行扩展。各回调独立撤销，单次挂载共用一条清理栈。成功或失败都交还记录，Host 决定提交或回滚。已提交记录由插件表持有。
5. 所有扩展都成功后同步提交。初始挂载时，`ctx.use` 可读，`host.use` 不可读，`inspect()` 的两个列表为空。运行期同一批中的服务写入立即可见，`inspect()` 仍只显示批前记录。注册期间的外部副作用、已经发出的请求和已交付的引用无法自动撤回。

## 按 ID 卸载

`host.unmount(pluginId: string): boolean` 在当前 Host 内按注册时记录的 ID 查找，区分大小写。只允许在 `booted` 和 `running` 调用。阶段和重入检查先于参数校验。

| 情况 | 结果 | 对 Host 的影响 |
| --- | --- | --- |
| 纯扩展插件 | 返回 `true` | 先摘除记录，再逆序执行同步清理 |
| 未找到 ID，含重复卸载 | 返回 `false` | 无变化，无卸载事件 |
| 声明过服务或任务，含混合插件 | 抛出 `PLUGIN_NOT_REMOVABLE` | 保留整个插件，无清理和卸载事件 |
| 非字符串、空字符串或带首尾空白 | 抛出 `INVALID_ARGUMENT` | 无变化 |
| 阶段不允许或重入 | 抛出 `INVALID_PHASE` 或 `REENTRANT_OPERATION` | 无变化 |
| 清理失败 | 抛出 `DISPOSE_FAILED` | 已摘除插件并释放 ID，剩余清理仍执行 |

`PLUGIN_NOT_REMOVABLE` 的 `details` 包含 `{ pluginId, operation: "unmount" }`。这类插件在停机时统一释放。`PLUGIN_REQUIRES_BOOT` 专用于热挂载准入失败。

**同一 ID 重挂后，卸载请求会命中新挂载。** 若调用方有延迟执行的卸载任务，应在替换插件前取消过期任务。修改声明对象的 ID 不会改变已提交记录的 ID。

## 生命周期

| `phase()`       | 允许的操作                                    |
| --------------- | --------------------------------------------- |
| `created`       | `boot` 或直接 `shutdown`                      |
| `booting`       | 仅检查状态，停机请求被拒绝                    |
| `booted`        | 读服务、挂载或卸载、`start`、`shutdown`       |
| `starting`      | 读服务、`shutdown` 打断启动并等待当前钩子结束 |
| `running`       | 读服务、挂载或卸载、`shutdown`                |
| `shutting_down` | `shutdown` 返回进行中的同一个 Promise         |
| `stopped`       | `shutdown` 幂等，不能重启                     |

所有阶段都允许 `phase()` 和 `inspect()`，观察者也只允许这两项。`use(token)` 缺失时抛 `SERVICE_NOT_FOUND`，`tryUse(token)` 缺失时返回 `undefined`。运行期同步挂载回调允许读服务，禁止重入修改。`boot`、`start`、`shutdown` 的错误通过 Promise 拒绝报告，挂载和卸载同步抛错。

`start({ signal })` 按拓扑顺序启动，单元内 FIFO。`shutdown({ signal })` 对已进入的单元逆拓扑执行 `onStop`，再逆挂载顺序撤下扩展，最后逆拓扑释放单元。每一段内部均按 LIFO 清理。直接从 `booted` 停机跳过停止钩子。启动期间并发停机时，`start` 报 `START_ABORTED`，清理失败归停机调用方。停止信号即使已经中止，也会传给停止钩子。

## 失败边界

| 操作                           | 清理范围                                          | 结束状态                                 |
| ------------------------------ | ------------------------------------------------- | ---------------------------------------- |
| 身份、收集、图校验失败         | 没有执行期清理                                    | 初始装配进入 `stopped`，热挂载保持原阶段 |
| 工厂、任务或绑定失败           | 失败单元及此前单元                                | `stopped`                                |
| 初始扩展失败                   | 当前部分挂载、此前挂载、启动单元，跳过停止钩子    | `stopped`                                |
| 热挂载失败                     | 仅本批已进入的挂载，含失败项                      | 原阶段                                   |
| 卸载清理失败                   | 继续尝试该作用域的剩余钩子，记录已摘除，ID 可复用 | 原阶段                                   |
| 启动失败、启动取消或运行后停机 | 已进入单元的停止钩子、挂载、单元释放              | `stopped`                                |

清理成功时原样抛出主因，包含 `throw undefined`。失败回滚在最外层合并一次，`ROLLBACK_FAILED.cause` 保留主因，`details.failures` 按发生顺序列出所有清理错误。单独卸载或停机失败报 `DISPOSE_FAILED`。用 `error instanceof ZeroError && error.is("ROLLBACK_FAILED")` 收窄详情类型。清理阶段为 `stop`、`unmount`、`dispose`，`hookIndex` 从零开始按登记顺序计数。

## 观测

`createHost({ onEvent, onEventError })` 同步分发[事件](observer.ts)，隔离观察者同步异常。`inspect()` 返回深冻结、可序列化的 `{ phase, plugins, services }`。服务按绑定顺序列出 `serviceId` 和 `pluginId`。插件按提交顺序各占一条，包含 `pluginId`、`removable`、`mounted`、`disposeHookCount`。后两项只反映挂载作用域。混合插件撤下扩展后保留身份，直至单元释放结束。快照不含服务引用或回调。

- `plugin:register:error` 包含操作、插件 ID 和异常。`boot:plan` 包含输入顺序的 `pluginIds` 和拓扑顺序的 `units`。单元身份由 `kind` 和 `serviceId` 或 `taskName` 描述。
- `boot:unit`、`start:unit`、`stop:unit`、`dispose:unit` 分别报告装配、启用、停止和释放。每组使用 `:start` 和 `:end`。
- `mount:start/end` 和 `unmount:start/end` 按作用域配对。挂载失败给出从零开始的 `extIndex`。`mount:end` 只报告一个作用域的结果。
- `boot:rollback:start/end` 包围执行开始后的全部回滚，含零单元时的初始挂载失败。`mountCount` 包含失败作用域。`boot:end` 在提交或失败收尾后触发一次。
