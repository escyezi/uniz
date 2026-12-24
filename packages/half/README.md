# @escyezi/half

Half 在一个 [Zero Host](../zero/src/layer1/README.md) 上启动应用。它负责读取配置、发现插件、提供运行环境、响应退出请求。插件的注册、依赖排序、回滚和停机沿用 Zero。

## 启动

在仓库根目录执行 `bun run example` 可以试用[命令行示例](../../apps/example/README.md)。它的[入口](../../apps/example/main.ts)只需要两行。

```ts
import { createHalfApp } from "@escyezi/half";

await createHalfApp().run();
```

每个应用实例只能运行一次。`run()` 在停机清理完成后返回，启动或清理失败时抛出异常。进程收到 `SIGINT`、`SIGTERM` 或调用 `app.requestStop()` 时请求退出。插件可以注入 `requestStopService` 调用同一个函数，避免在钩子内等待自身停机。

### 覆盖引导选项

| 选项 | 默认行为 |
| --- | --- |
| `root` | 从 `dirname(Bun.main)` 解析应用内路径，创建 `data/` 目录。 |
| `logger` | 使用控制台。引导流程和 `loggerService` 共享同一个实例，传入的 Logger 由调用方管理。 |
| `configLoader` | 按应用根目录解析 `CONFIG_FILE` 或 `config.toml`，只读取一份 TOML。 |
| `pluginSources` | 使用 `[directorySource("plugins")]`。传入的列表替换默认来源，空列表只装配内置插件。 |

例如，测试时可以直接提供配置与内存插件。配置加载器和每个来源都接收同一份 `Environment`，插件通过 `environmentService` 读取其中的 `root`、`dataDir` 和 `env` 快照。

```ts
import { createHalfApp, loggerService, requestStopService } from "@escyezi/half";
import { defineExtension } from "@escyezi/zero";

await createHalfApp({
  root: import.meta.dirname,
  configLoader: () => ({}),
  pluginSources: [
    () => [{
      id: "welcome",
      origin: "inline",
      load: () => defineExtension((ctx) => {
        ctx.use(loggerService).info("Hello");
        setImmediate(ctx.use(requestStopService));
      }),
    }],
  ],
}).run();
```

## 插件目录与配置

1. Half 按来源顺序发现插件。目录来源按名称排序，读取每个非隐藏子目录的 `manifest.json`。最小清单为 `{"id":"counter"}`。所有 ID 要求唯一，包含禁用插件和内置的 `half:runtime`、`half:supervisor`。
2. 插件默认启用。在 TOML 的 `[plugins]` 下配置 `counter = false` 可跳过它的配置和入口模块。开关以清单 ID 为准，未知 ID 会产生警告。
3. 启用的插件可用单独的 [config.ts](../../apps/example/plugins/counter/config.ts) 默认导出 `defineConfig(path, schema)`。MVP 试用同步 Valibot Schema，每个插件声明一个可选配置段，点分路径对应嵌套表。省略整段时以空表应用默认值，输出应为普通数据。所有配置通过校验后才导入 [plugin.ts](../../apps/example/plugins/counter/plugin.ts)。
4. `plugin.ts` 默认导出同步 `register(r)` 或 `defineExtension(setup)`。Half 用内置插件提供配置服务，业务插件仍可只注册扩展。扩展通过 `ctx.use(config.service)` 获取类型化快照，服务和任务通过 `deps: { settings: config.service }` 注入。`configService` 以完整声明路径为键，仅包含已校验的只读配置段。
5. Half 把所有定义一次性交给 `host.boot()`，再调用 `host.start()`。入口插件用 `onStart` 接收请求，用 `onStop` 停止接收并等待在途请求，最后由 Zero 撤销扩展并释放资源。

当前配置和启用列表随启动固定，改动后重启。[Supervisor](src/supervisor.ts) 暂时只提供随服务最终释放而中止的 `signal`。`onStop` 早于该信号，插件应自行完成排空。后台任务托管、动态挂载后的激活和取消策略见[待讨论的问题](../../doc/proposal/supervisor.md)。
