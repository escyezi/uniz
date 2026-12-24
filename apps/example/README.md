# Half 命令行示例

在仓库根目录运行 `bun run example`，输入 `help` 查看命令。也可以一次送入多条命令，输入结束时应用自动停机。

```bash
printf 'help ping\naliases\nhi Half\np\nping\nreset\nstats\nexit\n' | bun apps/example/main.ts
```

`help ping` 会显示命令由 `counter` 提供。`p` 是 `ping` 的别名，两次调用共享计数器，依次返回 `1`、`2`。`reset` 恢复初始值。`stats` 统计此前成功执行的命令，这里会显示 6 条。

## 从哪看 API

[main.ts](main.ts) 只启动 Half。[sdk.ts](sdk.ts) 集中定义应用自己的命令、管道、事件和服务令牌。可以沿着一次 `p` 调用，从输入读到最终的统计事件。

| 插件 | 在示例里做什么 | 用到的接口 |
| --- | --- | --- |
| [console](plugins/console/plugin.ts) | 读取标准输入，收到 `exit` 或 EOF 时请求停机，等待当前命令完成 | `r.task`、`onStart`、`onStop`、`requestStopService` |
| [core](plugins/core/plugin.ts) | 装配注册表、管道和事件总线，提供命令分发服务 | `attach`、`r.service`、`deps` |
| [aliases](plugins/aliases/plugin.ts) | 把 `p` 改写为 `ping`，同时提供 `aliases` 命令 | `filters.add`、`registerCommand` |
| [counter](plugins/counter/plugin.ts) | 用一个闭包给 `ping` 和 `reset` 共享计数 | `defineExtension`、`ctx.use(config.service)` |
| [stats](plugins/stats/plugin.ts) | 订阅成功执行事件，提供统计服务和查询命令 | `r.service`、`bus.on`、`r.ext` |
| [about](plugins/about/plugin.ts) | 显示应用目录和可选的统计信息 | `environmentService`、`ctx.tryUse` |
| [greeting](plugins/greeting/plugin.ts) | 读取问候语配置，省略名字时使用默认值 | `defineConfig`、`registerCommand` |
| [help](plugins/help/plugin.ts) | 按需列出已注册命令或查询提供者 | `commands.use`、`ownerOf` |

## 可以试的改动

在 [config.toml](config.toml) 中做下面的修改，每次重启后观察效果。

- 把 `stats = true` 改为 `false`。用 `help` 确认命令消失，`about` 仍可显示应用目录。
- 在 `[counter]` 中加上 `start = 10`，将 `step` 改为 `3`。`p` 返回 13，`reset` 返回 10。
- 将 `step` 改为 `0`，启动前会报出 `counter.step` 的约束。再在 `[plugins]` 下加上 `counter = false`，应用会跳过这段配置，`aliases` 也会隐藏 `p`。

命令系统依赖 `core`，交互入口由 `console` 提供。关闭 `console` 后仍可用进程信号停机。已有的 [Zero 示例](../../packages/zero/example/main.ts) 可以单独演示运行中的卸载和重挂。
