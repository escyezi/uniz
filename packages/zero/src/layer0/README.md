# Zero 插件入口与上下文

插件入口的类型是 `PluginRegister = (r: Registrar) => void`。ID 由清单声明，调用方组装成 [Layer 1](../layer1/README.md) 的 `PluginDefinition`。Layer 0 唯一的运行时导出为 `defineService`。

## 声明一个插件

[计数器的清单](../../example/counter/manifest.json) 只需提供身份。

```json
{ "id": "counter" }
```

[计数器入口](../../example/counter/plugin.ts) 只导出声明行为。状态放在注册函数内，每次重新挂载都会创建新的计数器。

```ts
import type { Registrar } from "@escyezi/zero";
import { commands } from "../commands.ts";

export default function register(r: Registrar) {
  let count = 0;
  r.ext((ctx) => commands.register(ctx, "ping", () => String(++count)));
}
```

同一个入口可以同时声明多种行为。参见 [core 的入口](../../example/core/plugin.ts)。

| 方法                     | 执行与返回值                                                             | 生命周期                       |
| ------------------------ | ------------------------------------------------------------------------ | ------------------------------ |
| `r.service(token, spec)` | 按拓扑执行 `create(ctx)`，支持 Promise，结果绑定到令牌。`undefined` 非法 | 可登记启停钩子与同步或异步清理 |
| `r.task(name, spec)`     | 按拓扑执行 `execute(ctx)`，支持 Promise，无服务产出                      | 同服务，任务名在插件内唯一     |
| `r.ext(callback)`        | 服务绑定冻结后同步运行，可查询全部已绑定服务                             | 同一插件本次挂载共享同步清理栈 |

服务依赖用令牌对象引用匹配。`defineService<T>(id)` 每次创建新的冻结令牌，同名令牌无法访问另一个令牌的实例。ID 用于查重与诊断。服务类型保持不变性，`create` 的结果类型由令牌决定。`deps` 和 `optDeps` 各自生成只读快照，后者的值可能为 `undefined`。依赖只指向服务。缺失必填依赖与已解析依赖构成的环都会阻止执行。

```ts
import { defineService, type Registrar } from "@escyezi/zero";

export const name = defineService<string>("name");
export const prefix = defineService<string>("prefix");
export const title = defineService<string>("title");

export default function register(r: Registrar) {
  r.service(title, {
    deps: { name },
    optDeps: { prefix },
    create: ({ deps, optDeps }) => (optDeps.prefix ?? "") + deps.name,
  });
  r.service(name, { create: () => "Zero" });
}
```

## 上下文的有效期

| 对象           | 能力                                                      | 撤销时机                           |
| -------------- | --------------------------------------------------------- | ---------------------------------- |
| `Registrar`    | `id`、`service`、`task`、`ext`                            | 同步 `register` 返回或抛错         |
| `BootContext`  | `id`、`deps`、`optDeps`、`onStart`、`onStop`、`onDispose` | 当前工厂或任务结束，异步时等到结算 |
| `MountContext` | `id`、`use`、`tryUse`、`onDispose`                        | 每个 `ext` 回调返回或抛错          |

三个对象都冻结，`id` 来自同一份输入快照。撤销后调用方法会抛 `CONTEXT_REVOKED`。同步回调先撤销上下文，再检查返回值。`register`、`ext` 或挂载清理返回 Promise 或 thenable 会触发 `ASYNC_NOT_SUPPORTED`。注册函数可以把 `r` 传给同步辅助函数。

两类执行上下文都满足 `DisposeScope`。登记能力时将作用域传给[组合原语](../layer2/README.md)，由其登记清理。在长期回调中使用局部变量保存所需服务或方法。外部实参、依赖快照和已交给其他代码的函数仍可能被调用方持有。

## 启停与释放

- `onStart(signal)` 适合打开入口或启动后台任务。所有初始挂载在此之前完成。
- `onStop(signal)` 适合关闭入口、等待在途工作。进入过的单元才会停止，包含只有停止钩子的单元以及启动到一半失败的单元。扩展此时仍在。
- `onDispose` 释放装配资源。即使跳过启动或装配中途失败，也执行已登记的清理。扩展先于单元撤销。
