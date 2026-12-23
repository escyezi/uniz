# 用 Supervisor 管理动态平台的生命周期

`uni` 用 `registerPlatform()` 组合平台注册表和 Supervisor。两者都是常驻 Service，具体平台可以随插件动态挂载和卸载。这个方案沿用 Zero Layer 0 和 Layer 1 的现有接口。

## 职责边界

- Zero Layer 2 提供 `defineKeyedRegistry` 等通用组件。[候选组件 Supervisor](../plan/zero-layer2/PLAN.md) 只管理资源的启动、取消和异步清理，不依赖任何业务类型。
- [Half](./half.md) 协调插件挂载、资源激活和卸载时的排空。
- `uni` 定义业务注册表，通过自己的插件 SDK 统一导出 `registerXxx(ctx, value)` 函数。平台如何停止接收消息、何时重试连接，都由 `uni` 决定。

## 插件写法

以下为拟议的 SDK 用法。QQBot 插件用 Zero Layer 2 的 [`defineExtension()`](../../packages/zero/src/layer2/README.md) 声明同步挂载回调。回调读取 Half 已校验的配置，为平台、撤回工具和媒体解析器创建一个共享客户端。三个注册函数都接收本次挂载的 `ctx`，卸载插件时一起撤销注册。

```ts
// apps/uni/src/plugins/qqbot/plugin.ts（节选）
import { defineExtension } from "@escyezi/zero";
import {
  registerPlatform,
  registerTool,
  registerMediaResolver,
} from "../../sdk/index.ts";

export default defineExtension((ctx) => {
  const client = new QQBotClient(ctx.use(config.service));

  registerPlatform(ctx, new QQBotPlatform(client));
  registerTool(ctx, new QQBotRecallTool(client));
  registerMediaResolver(ctx, new QQBotMediaResolver(client));
});
```

## SDK 内部实现

注册表留在 `uni` 内部，由核心插件装配。例如，核心插件调用 `tools.attach(r)` 提供按工具名查找的注册表。

```ts
// apps/uni/src/shared/tools.ts（拟议位置）
import { defineKeyedRegistry } from "@escyezi/zero";
import type { Tool } from "./tool.ts";

export const tools = defineKeyedRegistry<string, Tool>("uni:tools", {
  keyOf: (tool) => tool.declaration.name,
});
```

`registerTool()` 和 `registerMediaResolver()` 直接委托给各自的注册表。`registerPlatform()` 还把平台的启停交给 Supervisor。三个对象共用的客户端由平台统一关闭。

```ts
// apps/uni/src/sdk/index.ts（节选）
import type { MountContext } from "@escyezi/zero";
import { tools } from "../shared/tools.ts";

export function registerTool(ctx: MountContext, tool: Tool) {
  tools.register(ctx, tool);
}

export function registerMediaResolver(ctx: MountContext, resolver: MediaResolver) {
  mediaResolvers.register(ctx, resolver);
}

export function registerPlatform(ctx: MountContext, platform: Platform) {
  platforms.register(ctx, platform);
  supervisor.add(ctx, {
    start: () => platform.start(),
    cancel: () => platform.stopIngress(),
    stop: () => platform.stop(),
  });
}
```

## 启停顺序

- **挂载**时只登记实例。Half 在 `host.start()` 成功后激活初始平台，运行中则在整批挂载成功后激活新增平台。挂载回滚时尚未建立连接。
- **卸载**时，`host.unmount(id)` 同步撤销注册。Supervisor 通过 `ctx.onDispose()` 触发 `cancel`，并跟踪 `stop()` 返回的异步清理任务。Half 等待清理完成后再允许同 ID 重挂。
- **应用停机**时，先让所有平台停止接收新消息，保留客户端供已开始的媒体读取使用，等这些工作结束后再关闭连接。

## 待讨论的问题

上面的接口和启停顺序是以平台为例的候选方案。建议先讨论前两项，明确 Supervisor 托管什么，以及 Half 启动时需要等待什么。

1. **如何同时管理资源和后台任务？** 平台和 HTTP 服务器可以通过 `add(ctx, { start, cancel, stop })` 分别声明启停操作。长期运行的 Worker 可以通过 `spawn(ctx, signal => worker.run(signal))` 启动，在任务内部响应取消并用 `finally` 清理。是否需要同时提供两种接口？能否把资源的整个生命周期封装成一个可取消、可等待结束的任务，让两者共用底层实现？

2. **启动完成意味着什么？** `platform.start()` 可能在连接就绪时返回，`worker.run()` 却要到任务结束才返回。Half 如果等待所有 Promise 完成，长期任务就会阻塞应用启动。哪些资源需要等到就绪？如果允许后台启动，调用方如何获知资源已经可用？

3. **启动失败如何处理？** 单个资源启动失败时，其他资源能否继续运行？哪些失败应让 Half 终止启动？目前倾向由 Supervisor 捕获异常、记录状态并通知调用方，由业务层决定是否重试及重试间隔。

4. **如何取消和排空？** 是否需要同时保留同步的 `cancel()` 和异步的 `stop()`，还是可以用 `AbortSignal` 表达取消请求？平台仍在等待连接时发生卸载，如何中断启动并完成清理？排空超时或清理失败时，Half 应如何报告错误，何时允许同 ID 重挂？

5. **是否提供运行状态查询？** 例如，`supervisor.inspect()` 可以按插件 ID 列出托管任务及其状态。平台的重连任务仍在运行时，连接可能尚未就绪。Supervisor 和业务层各自应暴露哪些状态？

6. **是否内置周期调度？** 例如，是否提供 `supervisor.interval(ctx, 60_000, cleanup)`？目前倾向将调度独立出来，由调度器决定何时执行，Supervisor 负责取消任务和等待任务结束。
