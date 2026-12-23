# Host 状态机验证

在包目录运行 `bun test test/verification/state_machine`。[模型](oracle.ts) 独立记录阶段、常驻身份、可卸载插件 ID、服务绑定和钩子预期。[驱动](runner.ts) 通过公开 Host 执行操作，在稳定边界和回调探针中核对快照、可访问能力、钩子次数、顺序和错误归属。

| 测试组                              | 默认轮数 | 可配置项                  |
| ----------------------------------- | -------: | ------------------------- |
| 多操作序列                          |      500 | `ZERO_SM_RUNS`            |
| 并发与挂起探针                      |      120 | `ZERO_SM_CONCURRENT_RUNS` |
| 边界时序                            |      100 | `ZERO_SM_EDGE_RUNS`       |
| [混合声明批次](mixed_batch_test.ts) |      100 | 固定种子 `0xd1ce`         |

普通序列轮换 `balanced`、`boot_heavy`、`dynamic_heavy` 和 `adversarial_heavy`，计数校验要求覆盖所有错误码。用 `ZERO_SM_SEED` 配合 `ZERO_SM_PROFILE` 复现单个普通序列。单种子模式跳过全覆盖计数要求。

混合批次单独打乱服务提供方、消费任务、纯任务和纯扩展的输入顺序，随机选择每个插件的扩展数以及失败下标。按依赖图独立推导单元执行顺序，按输入推导挂载顺序，断言每个入口只执行一次、仅纯扩展的 `removable` 为 `true`、失败前已进入的作用域恰好逆序清理一次。

```bash
ZERO_SM_SEED=268435457 ZERO_SM_PROFILE=balanced bun test test/verification/state_machine/state_machine_test.ts
ZERO_SM_RUNS=2000 ZERO_SM_CONCURRENT_RUNS=300 ZERO_SM_EDGE_RUNS=200 bun test test/verification/state_machine --timeout=120000
```
