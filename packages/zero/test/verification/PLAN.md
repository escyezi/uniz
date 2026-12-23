# Zero 专项验证

在 `packages/zero` 运行 `bun test test/verification`。根目录的 `bun run test` 也包含这些测试。Bun 和 Node.js 的[冒烟脚本](gc/PLAN.md)单独运行。迁移前后的行为对比见[验收记录](../../../../doc/plan/zero-unified-plugin/REPORT.md)。

| 套件                                   | 验证内容                                           |
| -------------------------------------- | -------------------------------------------------- |
| [注册边界](adversarial/PLAN.md)        | 入口访问器、重入保护、重复引用、变更声明、失效代理 |
| [依赖图](graph/PLAN.md)                | 引用隔离、必填和可选边、拓扑及逆序清理             |
| [状态机](state_machine/PLAN.md)        | 随机调用序列、挂起操作、边界时序与混合批次         |
| [异步交错](async_interleaving/PLAN.md) | 撤销时机、半启动、停机抢占和异常归属               |
| [资源回收](gc/PLAN.md)                 | 弱引用、规模与深度、跨运行时行为                   |

[统一插件用例](../layer1/unified_plugin_test.ts) 直接验证示例入口、清单身份、热挂载准入、按 ID 卸载与 Host 隔离、管道和事件的在途快照、混合清理和失败归因。[导出边界](../boundary/zero_dependencies_test.ts) 限制生产源码只能相对引用本包源码。
