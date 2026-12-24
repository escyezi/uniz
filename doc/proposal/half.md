 # Half 通用应用框架初步提案

当前 [Half MVP](../../packages/half/README.md) 和 [命令行示例](../../apps/example/README.md) 可在仓库根目录用 `bun run example` 运行。示例试用了独立的 `config.ts` 和 Valibot，配置声明与 Supervisor 的接口仍可调整。

## 定位

**Half 是架构上的应用层（Layer 3），以独立包 `@escyezi/half` 放在 `packages/half`。** Half 取意于从 0 到 1 的中间一步。

`@escyezi/zero` 保留 Layer 0～2，提供插件契约、内存 Host 和通用组合原语，保持零运行时依赖。Half 通过 Zero 的公开接口构建应用框架，负责配置文件读取、插件发现和进程信号处理。具体应用通过插件组合业务功能。这样，单独使用 Zero 的应用无需引入这些启动约定。后续有实际需要时再评估合并两个包。

Half 借鉴 Spring Boot 的应用启动体验，提供默认约定，允许应用按需覆盖。**每个应用分两个阶段启动，只创建一个 Zero Host。** Half 先按 `createHalfApp()` 的配置项准备运行环境、确定插件列表，再将内置插件和业务插件交给 Host 装配和运行。

## 运行时选择

**Half 采用 Bun-first 策略。** 首版以 Bun 为默认运行和测试环境。Half 的默认加载器使用 `Bun.file()` 读取配置文件，用 `Bun.TOML.parse()` 解析 TOML，并利用 Bun 直接加载启用插件的 `plugin.ts`，无需预编译。

Bun 专有 API 集中在 Half 的运行环境和加载器中。Zero 保持 Bun 和 Node.js 双运行时验证。后续若有应用需要在 Node.js 上运行 Half，再评估适配范围。

## 应用入口

```ts
// apps/example/main.ts
import { createHalfApp } from "@escyezi/half";

await createHalfApp().run();
```

在仓库根目录运行 `bun apps/example/main.ts` 即可启动。Half 默认用 `dirname(Bun.main)` 作为 `root`，从其他工作目录启动同一入口时，仍会在 `apps/example/` 下读取 `config.toml` 并扫描 `plugins/`。需要以其他模块所在目录为根时，可在该模块中显式传入 `createHalfApp({ root: import.meta.dirname })`。

## 职责划分

| 模块 | 职责 |
| --- | --- |
| Application | `createHalfApp()` 返回的应用实例，面向开发者提供配置和运行入口。`run()` 负责从启动到退出的完整过程。 |
| Runtime | Half 的内部实现。驱动引导流程和 Zero Host，协调进程信号、启动失败回滚和最终清理。 |
| Bootstrap（引导阶段） | Runtime 根据应用入口传入的选项和默认值，按固定顺序读取配置、发现插件、完成校验，生成 `PluginDefinition[]`。 |
| [Zero Host](../../packages/zero/src/layer1/README.md) | 负责插件依赖编排、服务装配、扩展挂载、启动回滚和逆序停机。 |

## 内置能力

- **运行环境**统一管理应用根目录、数据目录和环境变量。
- **[配置管理](./config.md)**负责读取配置、应用默认值和启动前校验，为插件提供只读配置。
- **日志**为 Runtime 和插件提供统一的 `Logger` 接口，默认输出到控制台，支持按应用替换。
- **插件管理**默认扫描插件目录、读取 `manifest.json`、按配置筛选并加载 `plugin.ts`。Half 将清单 ID 和默认导出的注册函数组装成 `{ id, register }`。

## 引导配置项

`createHalfApp(options)` 按字段提供默认值。每个应用有一份运行环境、一个 Logger 和一个配置加载器，插件来源可以有多个。应用只需传入想替换的字段。以下 API 为草案。

```ts
interface ApplicationOptions {
  readonly root?: string;
  readonly logger?: Logger;
  readonly configLoader?: ConfigLoader;
  readonly pluginSources?: readonly PluginSource[];
}
```

| 配置项 | 默认行为 | 传入后 |
| --- | --- | --- |
| `root` | 以入口文件所在目录为应用根目录 | 用指定目录解析应用内路径 |
| `logger` | 使用控制台日志 | 引导阶段和运行阶段共用传入的实例 |
| `configLoader` | 按 `CONFIG_FILE` 或默认文件名 `config.toml` 读取一份 TOML | 调用指定加载器一次，Half 仍负责插件筛选、默认值和校验 |
| `pluginSources` | 扫描根目录下的 `plugins/` | 按数组顺序调用指定来源，替换默认扫描列表 |

例如，下面的应用保留默认的 TOML 加载器，同时从本地目录和应用自定义的工作区来源发现插件。

```ts
await createHalfApp({
  logger: myLogger,
  pluginSources: [directorySource("plugins"), workspaceSource],
}).run();
```

显式传入 `pluginSources: []` 会跳过业务插件发现，Half 的内置插件仍会装配。多个来源返回相同的插件 ID 时，Half 在导入入口模块前报错并列出冲突来源。

### 引导与运行的边界

`host.boot()` 需要一次性接收所有常驻插件。应用入口通过配置项指定如何读取配置和发现插件，配置文件决定启用哪些业务插件。引导流程由 Half 固定编排，加载器和插件来源只负责返回数据。

运行环境、Logger 和只读配置通过 Half 内置的 Zero 插件注册为 Service。拟议的 [Supervisor](./supervisor.md) 等运行期能力也可以通过普通 Zero 插件装配。内置插件和业务插件都沿用同步的 `register(r)` 入口。

## 日志接口

`@escyezi/half` 沿用 `uni` 的四个日志级别和可选的结构化字段，方便迁移现有调用。

```ts
export type LogFields = Readonly<Record<string, unknown>>;

export interface Logger {
  debug(message: string, fields?: LogFields): void;
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, error?: unknown, fields?: LogFields): void;
}
```

`error` 的第二个参数专门接收异常，第三个参数补充业务字段。使用 `unknown` 让调用方可以直接传入 `catch` 捕获的值。

```ts
try {
  await platform.start();
} catch (error) {
  logger.error("平台启动失败", error, { platformId });
  throw error;
}
```

默认实现按级别调用同名的控制台方法。遇到 `Error` 时，将原始异常作为独立参数传给 `console.error`，保留堆栈和 `cause`。其他抛出值按原值输出。仅传消息时只打印消息。

应用可以传入任何符合 `Logger` 接口的实现，自行控制日志过滤、格式和输出位置。

```ts
await createHalfApp({ logger: myLogger }).run();
```

Runtime 在读取配置前选定 Logger，配置加载失败时也能使用它记录错误。内置插件通过 `loggerService`（`half:logger`）提供同一个实例。替换只对当前应用生效，不修改全局 `console`。

## 运行流程

1. Runtime 为省略的配置项选用默认值，选定 Logger 并初始化运行环境。
2. Half 调用配置加载器读取一次配置，再依次调用各个插件来源，取得清单和延迟加载函数。Half 先检查 ID 冲突，再按配置筛选插件。禁用插件的入口模块不会执行。
3. Half 加载已启用的插件，按 Schema 补齐默认值并校验配置，再将内置插件和业务插件组装成一份定义列表。
4. Runtime 调用一次 `await host.boot(plugins)` 完成服务装配和初始挂载，再调用 `await host.start()` 开放外部入口。
5. 正常运行期间收到退出信号后，Runtime 等待 `host.shutdown()` 完成，再释放引导阶段创建的资源，确保插件排空期间仍能使用日志和运行环境。

资源由创建它的一方负责释放。引导失败时，Half 逆序释放自己已经创建的资源。`boot` 或 `start` 失败时，Zero 先回滚其管理的资源，Half 再释放引导资源。应用传入的 Logger 由调用方管理。

## 迁移方向

先用 `example` 验证启动、插件装配和停机流程。迁移 `uni` 时，数据库、平台连接、Agent 和后台任务由各自的插件管理生命周期，Half 保持领域无关。

插件身份、注册阶段和热卸载边界见 [Zero Host](../../packages/zero/src/layer1/README.md)。插件配置 Schema 的声明方式留待后续讨论。
